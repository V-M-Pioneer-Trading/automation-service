# automation-service

The autopilot. Decides what each ship should do next, drives it there, watches
for trouble, and records everything it did and why.

It never calls SpaceTraders directly. Every read and every ship action goes
through the three game-facing services, and everything it learns or decides
is written to its own Postgres.

```mermaid
flowchart LR
    UI[command-interface<br/>operator UI] -->|arm / pause / abort<br/>knobs, replan| AS
    AI[ai-service<br/>AI supervisor] -->|reads digest & policy knobs<br/>writes policy knobs, ai_* events| AS
    AS[automation-service] -->|ship state, agent, contracts,<br/>buy / sell| AG[agent-service]
    AS -->|orbit, dock, navigate,<br/>survey, extract, refuel, deliver| FL[fleet-service]
    AS -->|waypoints| NAV[navigation-service]
    AS -->|markets| MKT[market-service]
    AS -.->|every outbound call carries<br/>its own machine token, actions also their work label| AG
    AS -.->|what does this caller's bearer carry?<br/>guarded routes only| AUTH[auth-service]
    AS --- DB[(Postgres<br/>tasks, knobs, events,<br/>observations, anomalies)]
    AS -->|anomaly webhook| WH[operator webhook]
    AG & FL & NAV --> ST[(SpaceTraders API)]
```

**New here?** Read [How it decides](#how-it-decides) first. It's the part that
matters, and it's shorter than it looks. Implementation notes for contributors
and coding agents live in [CLAUDE.md](CLAUDE.md).

- [How it decides](#how-it-decides)
- [What the fleet has learned](#what-the-fleet-has-learned)
- [Knobs](#knobs)
- [The work loops](#the-work-loops)
- [Autopilot lifecycle](#autopilot-lifecycle)
- [Replan](#replan)
- [Shadow mode](#shadow-mode)
- [Watching for trouble](#watching-for-trouble)
- [Replaying decisions](#replaying-decisions)
- [API](#api)
- [Configuration](#configuration)
- [Authentication](#authentication)
- [Developing](#developing)
- [Known limitations](#known-limitations)

---

## How it decides

Three kinds of work compete for every ship: **mine** an asteroid, **run**
a contract, **scout** a market to refresh its prices. They're compared in one
currency, **expected credits per hour**, and the highest number wins.

```
mining     score = (credits this field earns per cycle × mine weight) / cycle hours
contract   score = (expected profit × contract weight) / cycle hours
scouting   score = (credits per refresh × how stale the market is) / cycle hours

cycle hours = distance / ship speed + fixed overhead
```

That's the whole model. It lives in [`src/scoring.ts`](src/scoring.ts) as pure
functions with no I/O, which is what lets it be unit-tested directly and
re-run over history (see [Replaying decisions](#replaying-decisions)).

These rules apply before any of it matters:

| Rule | What it means |
|---|---|
| **Nothing that earns nothing** | A score at or below zero is not a candidate. That is what makes `mine.taskWeight = 0` an off switch rather than a demotion, and what keeps a contract that can only lose money on the ground. |
| **Cash floor** | Work whose estimated cost would drop credits below `credit.reserveFloor` is removed from consideration, not scored against. If everything reachable would breach it, the ship deliberately idles. Running out of money for fuel is not recoverable in SpaceTraders, so the floor defaults to a real reserve rather than zero. Contract discovery applies it before accepting too (meta#465), counting the advance and also holding back accepted contracts no ship works yet. The floor is judged on the balance minus what contracts already assigned to a ship still have to buy (meta#198), so two ships are never given two contracts the balance covers only one at a time. Fuel for mining and scouting already under way is not held back. |
| **What a ship can do** | A kind of work the stored ship cannot do (no mining laser or surveyor for mining, no cargo hold for contracts) is never assigned to it, pinned or not (meta#198). A ship with no fuel tank (a probe) flies without fuel: no range limit, no fuel cost, never refuels. Contract discovery, which accepts contracts, runs only for an idle ship that may and can work one. |
| **Charted systems only** | The planner runs only for a ship whose system navigation-service lists as charted (meta#198); a ship anywhere else waits without a task, logged once, until the system is opened on the map. Planning never makes navigation-service walk a system. |
| **Reachability** | A target the ship can't route to isn't a candidate. Routing is fuel-aware: a leg costing more fuel than the tank is impossible, and an intermediate stop must sell FUEL (meta#394). The ship flies those stops, refuelling at each (meta#457). Outside CRUISE a ship flies no stops, so each leg must be one flight at that mode's fuel (meta#490), and it refuels only where it departs from, where FUEL is sold (meta#545). |
| **A way out** | A target is a candidate only if the ship can leave it again (meta#456): after its last target it can still fly, on the fuel it then has, to a waypoint that sells FUEL (the target itself counts), or to a marketplace nobody has read. An unread market is never a refuel stop. Accepted risk: a ship can fly to one, find no FUEL and be stuck. A known one is taken first. A ship that stands where no such waypoint is in reach gets no target and is reported (`noExitInReach`), and no contract is discovered or accepted through it. This is judged at the fuel of the ship's flight mode (meta#545). Ships without a tank are not asked. |

```mermaid
flowchart TD
    S([ship needs a target]) --> D[discover & evaluate<br/>new contracts]
    D --> L[load one snapshot:<br/>waypoints, credits, knobs,<br/>calibrated model]
    L --> M[score the<br/>asteroids]
    L --> C[score every accepted,<br/>unassigned contract]
    L --> K[score every<br/>marketplace by staleness]
    M & C & K --> F{drop anything unreachable,<br/>over the cash floor,<br/>or scoring ≤ 0}
    F --> W{highest score?}
    W -->|contract| TC[contract task]
    W -->|scout<br/>ties beat contracts| TS[scout task]
    W -->|mine| TM[mining task]
    W -->|nothing viable| TI[idle, try again next tick]
```

### A worked example

A ship sits at a market. Two asteroid fields are in range:

| | distance (one way) | round trip | credits/cycle | cycle hours | score |
|---|---|---|---|---|---|
| `BELT-NEAR` | 10 | 20 | 4,200 (measured here) | 20/30 + 0.3 = **0.97** | **4,340 cr/h** |
| `BELT-FAR` | 90 | 180 | 11,800 (measured here) | 180/30 + 0.3 = **6.3** | **1,873 cr/h** |

`BELT-NEAR` wins, despite being worth less than a third as much per trip,
because it turns around six times faster. Now suppose a few more cycles at
`BELT-FAR` come back richer still, say 60,000, and its score becomes 9,524
cr/h. The planner switches, on its own, with no knob touched.

**That switch is only possible because `credits/cycle` differs per field.** If
it were one fleet-wide constant, it would cancel out of every comparison and
scoring would collapse into "always pick the nearest field". Which brings us to
the next section.

---

## The ship worth buying (meta#518)

`GET /autopilot/ship-proposal` names one ship: of every type with a stored price at a shipyard, in a system a ship of
ours is in, the one that pays its price back soonest. Nothing is bought without the operator's press (below).

- **The ship** is built from the yard's stored entry (hold, tank, engine, mounts), standing at the yard, and scored by
  the planner with the credits left after buying it. Its mining figure is lowered for a smaller hold than the fleet's
  biggest miner and a slower engine than its fastest ship, never raised. A contract is judged with its real hold.
- **Work** is mining or a contract, and only free work: not the target of a ship's task, nor what an idle ship would earn
  at now. A hand-accepted contract gives the new ship no priority. Scouting and construction earn nothing. Siphoning and
  trading are not started by the autopilot, so they propose no ship, which would stand idle (trading: Shadow only logs
  the trade it would make).
- **Rules**, for a type that would earn, in this order: the credits left are not under `credit.reserveFloor` (ending on
  it is allowed: the ship comes with a full tank, though the autopilot sends it off only once the balance also
  covers that fuel) and cover the work; payback under `ship.maxPaybackHours`; paid back before the next reset. Without a
  proposal, `reason` is the rule the type with the shortest payback fails, and `nearest` names it.
- A contract counts only what it still pays: an advance already paid is in neither `creditsPerHour` nor the payback.
- One contract may justify a ship; `work.paysAtMost` says what it still pays. `work.basis` is `assumed` while a figure
  of the score is a knob's prior.

A scout at a shipyard reads it once on its visit (one game call), so the stored prices follow the scouts. A price can
still be old (`priceReadAt`) or missing. Where the shipyard has no market, the visit is logged as `scout_yard_read`.

### Buying it

`POST /autopilot/ship-proposal/confirm` with `shipType`, `yard`, `price` and `stamp` from the read. Operator only. It
works while armed, in shadow and in live, and it is the only way this service buys a ship.

- The press writes one **order** and sends nothing. There is one order at a time, and a stamp works once.
  A second press while one is under way answers `409 busy`.
- **Flight.** Any ship of ours at the yard will do, working or manual too: it gets no command. With none there, the
  next tick sends one, chosen as for the next contract's detour (a scout first, else an idle ship). In shadow that
  flight is one confirmed cycle. A working or manual ship is never sent. `proposal.buyer` says which ship and how long.
- **At the yard** one forced shipyard read (one game call). The purchase is made only if the price is at most 10 %
  above the one shown (`proposal.priceLimit`), and reserve floor, payback and reset still hold on that price.
- **One call.** The order is marked `buying` before it, and nothing repeats it. Without a clear answer the order is
  `unclear`: no further press until a reconcile has settled after the call, then the stored ships say whether a ship
  was bought (with `reconcile.intervalMinutes` 0 that needs a reconcile by hand). Meanwhile its price limit is held
  back from everything else the autopilot spends.
- An open order ends without a purchase on abort, restart, arming live, a change of mode, after two hours (paused or
  not), when the sent ship is taken or lost, or at a universe reset.
- The read shows it as `order`: `state` (`open`, `buying`, `unclear`, `bought`, `not-bought`, `refused`,
  `refused-price`, `ended`) and, for `ended`, `reason` (`interrupted`, `too-old`, `no-ship`, `ship-lost`, `not-sold`,
  `reserve-floor`, `payback`, `reset`).
- Events: `ship_purchase_confirmed`, `ship_purchase_ship_sent`, `ship_purchased`, `ship_purchase_refused_price`,
  `ship_purchase_unclear`, `ship_purchase_ended`.

## What the fleet has learned

The scoring model needs five facts about the universe: what a mining cycle
earns, how fast ships fly, how long the non-flying part of a mining cycle and of
a scout or contract task takes, and what fuel costs.

These used to be hand-typed constants. They're now **measured from the fleet's
own history**:

| Fact | Measured from | Until then |
|---|---|---|
| Credits per mining cycle, **per field** | Every completed cycle: what it sold, at which field | `mine.creditsPerCyclePrior` |
| Ship speed | Real flights: the game reports both endpoints' coordinates and both timestamps | `travel.speedUnitsPerHourPrior` |
| Fixed cycle overhead | Measured cycle time minus the travel that cycle's distance accounts for | `cycle.overheadHoursPrior` |
| Dock time of scout and contract tasks, one figure | Each finished task: time from assignment to idle minus the flight its distance accounts for, floored at 0 | `cycle.transactOverheadHoursPrior` |
| Fuel credits per unit distance | Real refuel purchases: credits paid per market unit bought; one market unit is 100 fuel, and one fuel is one unit of distance in cruise flight | `fuel.creditsPerUnitDistancePrior` |

```mermaid
flowchart LR
    F[flight completes] -->|distance, hours| T[(travel_observation)]
    R[ship refuels] -->|market units, credits| T
    C[mining cycle completes] -->|field, revenue,<br/>hours, distance| M[(mining_observation)]
    S[scout or contract task completes] -->|hours, distance| D[(dwell_observation)]
    T & M & D -->|recency-weighted<br/>half-life decay| CAL[calibrated model]
    P[model knobs<br/>*Prior] -->|only where nothing<br/>has been observed| CAL
    CAL --> PL[planner scores]
```

Every flight of the autopilot is also stored in `flight_observation` (meta#392),
from the navigate answer the tick already gets: ship, frame, engine, flight mode,
origin, destination, distance, fuel consumed (ship fuel as the game reports it,
not market units) and flight time, empty where the
answer or the stored ship does not say (a ship with no tank burns 0). The sell leg
reads it for fuel per distance per ship and flight mode ([Mining](#mining)).
Hand flights through fleet-service are not in it. Rows are kept 30 days
([Retention](#retention)) and go with a [game reset](#after-a-game-reset-meta352).
An older image, after a rollback, leaves the table alone at a reset.

**Dock time** (meta#132) is what a scout or contract task takes apart from
flying: docking, buying, delivering, fulfilling and the market read, plus the
slow steps of other ships in the same walk, which is dock time as this fleet has
it. A ship slower than the fleet-wide speed adds its extra flight time to the
figure too. Waiting for work is not measured. A task gives no sample when it was
assigned to a ship in flight, or when during it the autopilot was paused,
shadowed, stopped or restarted, the ship was taken manually, the tick or one of
that ship's steps failed (a failed planner read alone discards nothing), the
ship was missing from the fleet read, or it was released, abandoned or settled
by hand. Times are kept per ship in memory, so a restart never counts downtime.

The figure moves the choice between mining, contracts and scouting. A **shorter**
dock time raises the scores of scouting and of short contracts against mining; a
**longer** one lowers them. Real dock time is a few 5 s ticks, about 0.01 h (an
estimate) against the 0.1 h assumed before: that raises a scout score about 3.7
times at 0.023 h of flight, and up to 10 times between waypoints at the same
coordinates, so miners may turn to scouting, with the extra flights and market
reads that brings. At about 0.023 h of flight, lowering
`scout.creditsPerRefresh` from 500 to about 135 keeps the earlier visit rate;
the right figure depends on the flight.

Older observations count for less, on a half-life set by
`observation.halfLifeHours`, so a field that has got better recently outweighs
how it behaved yesterday.

**One lucky trip does not swing an estimate**, because decay alone would not
stop it: an average over a single cycle *is* that cycle. Every field's estimate
is therefore shrunk toward the fleet average, as though it carried two extra
cycles at the fleet's typical rate. A field with one anomalously rich trip is
pulled most of the way back; a field measured four or five times is believed on
its own terms. Without that, one good survey could send the fleet to a distant
field and the only cycles able to correct the error were the ones the error
itself caused.

**Before there's data**, each falls back to its `*Prior` knob, and the planner
behaves exactly as it did before any of this existed. There's no cold-start
cliff; a brand new fleet just prefers whatever is closest until it knows better.

Every planner decision logs which numbers it used **and whether each was
measured or assumed**, so a surprising choice can be explained rather than
guessed at. `GET /planner/model` shows the current state of that:

```json
{
  "model": {
    "creditsPerCycleByWaypoint": { "X1-AB12-BELT": 4213.4 },
    "fleetCreditsPerCycle": 4213.4,
    "speedUnitsPerHour": 27.6,
    "overheadHours": 0.42,
    "transactOverheadHours": 0.02,
    "fuelCreditsPerUnitDistance": 4.1,
    "provenance": {
      "creditsPerCycle": "measured", "speed": "measured",
      "overhead": "measured", "transactOverhead": "measured", "fuel": "prior",
      "miningSampleCount": 14, "flightSampleCount": 28, "refuelSampleCount": 0,
      "dwellSampleCount": 9,
      "waypointsWithOwnAverage": ["X1-AB12-BELT"]
    }
  }
}
```

---

## Knobs

Every tunable number, with bounds, stored in Postgres and editable through the
API. Knobs come in three classes, and **the class is the point**:

| Class | What it is | Who may write it |
|---|---|---|
| **model** | A claim about how the universe behaves. Calibrated from observation; the stored value is only a cold-start prior. | Operator (to test a hypothesis). **Not the AI.** |
| **policy** | A preference with no measurable true value. | Operator **and the AI supervisor**, except the `trade.*` knobs: operator only. |

| **alert** | The threshold that decides when something is wrong. | Operator only. **Not the AI.** |

Model knobs are fenced off because editing one doesn't change reality; it
changes what the planner *believes* about reality, which is how you get a fleet
confidently flying to the wrong asteroid. Alert knobs are fenced off for a
sharper reason: an agent that can widen its own alarm thresholds will
eventually resolve "profit dropped" by deciding profit drops are fine.
`GET /planner/knobs?class=policy` is what the supervisor reads, and the filter
is applied server-side so the restriction holds even if a client forgets it.

**The fence is enforced on writes, not only on reads.** Being shown fewer
knobs is not a control: the supervisor could always have named one it wasn't
shown. `PUT /planner/knobs/:name` now checks the knob's class against the
caller, inside the same row lock as the write. Both kinds of caller need
`planner:advise` (not `fleet:control`; decision 22). A human operator may then write any class. The supervisor,
presenting a Clerk M2M token that auth-service reports as `kind: "machine"`,
may write `policy` only and gets `403` otherwise — so it cannot resolve "the
error alarm fired" by making the error alarm unable to fire. What trading may spend is the operator's alone
(meta#483): the `trade.*` knobs are `policy`, listed by `GET /planner/knobs` with the others, left out of
`?class=policy`, and a machine's write answers `403`. Either way the
change lands in the event log with the caller's verified `sub` as its actor.

### model

| Knob | Default | Meaning |
|---|---|---|
| `mine.creditsPerCyclePrior` | `5000` | Assumed revenue per mining cycle, until real cycles replace it. |
| `travel.speedUnitsPerHourPrior` | `30` | Assumed ship speed, until real flights are timed. |
| `cycle.overheadHoursPrior` | `0.3` | Assumed survey+extract+cooldown+sell time for a **mining** cycle, until real cycles replace it. |
| `cycle.transactOverheadHoursPrior` | `0.1` | Assumed non-travel time for a task that only docks and transacts (a scout's market read, a contract's purchase, delivery or fulfil), until such tasks finish and are timed ([What the fleet has learned](#what-the-fleet-has-learned)). The sell leg's ranking uses the knob itself, measured figure or not ([Mining](#mining)). |
| `fuel.creditsPerUnitDistancePrior` | `0.8` | Assumed fuel cost per unit distance, until real refuels replace it. |
| `observation.halfLifeHours` | `6` | How fast old observations stop counting. Lower adapts faster but is noisier. |

### policy

| Knob | Default | Meaning |
|---|---|---|
| `mine.taskWeight` | `1` | How much to favour mining. `0` disables it. |
| `contract.taskWeight` | `1` | How much to favour contracts, same units. `0` disables them. |
| `contract.minProfitThreshold` | `0` | Minimum expected profit to accept a contract. Raise to be pickier. `credit.reserveFloor` can refuse a contract that clears it. |
| `scout.creditsPerRefresh` | `500` | What refreshing one market's prices is worth. `0` disables scouting, except the flight to a faction waypoint for a contract (meta#511). |
| `scout.stalenessThresholdHours` | `0.5` | Staleness at which a refresh is worth its full value. |
| `credit.reserveFloor` | `5000` | Cash floor the planner will never spend past. `0` switches the protection off. |
| `trade.minMarginPercent` | `10` | A batch of a trade is bought only if expected revenue minus fuel is at least its cost plus this percentage, and always more than its cost (0 to 1000). Operator only. |
| `trade.maxCreditsShare` | `10` | Percentage of the credits above the floor one trade may spend on goods (0.1 to 100). Operator only. |
| `trade.maxPriceAgeMinutes` | `30` | A trade is only started on prices at most this old (1 to 1440). Operator only. |
| `ship.maxPaybackHours` | `24` | A ship is proposed (meta#518) only when it pays its price back in fewer hours (1 to 336). Nothing is bought without the operator. |
| `mine.failureRetryLimit` | `3` | Consecutive failures on a target before giving up on it. |
| `replan.debounceSeconds` | `30` | Minimum gap between replans; bursts coalesce into one. |

### alert

| Knob | Default | Meaning |
|---|---|---|
| `anomaly.shipIdleMinutes` | `10` | Minutes without progress (outside a known wait) before a ship is flagged idle. |
| `anomaly.profitDropFraction` | `0.5` | Earnings stalled if the newest hour's earnings fall below this fraction of the mean of the earlier hours of the last 6. |
| `anomaly.creditsFlatWindowHours` | `2` | Earnings also stalled if credits show no net increase across this window. What was paid for construction material counts as if still there. No `earnings_stalled` at all while ships work on a construction site and nothing else earns (meta#589). |
| `anomaly.noEarningsMinutes` | `60` | Earnings also stalled if nothing at all sells across this window while armed or paused. |
| `anomaly.consecutiveFailureLimit` | `3` | Consecutive failures on one ship that raise an anomaly. |
| `anomaly.errorRateThreshold` | `0.1` | Error fraction of recent ship-task events — any task kind — that flags the fleet as failing. |
| `anomaly.errorRateWindowMinutes` | `5` | Window that fraction is computed over. |
| `anomaly.marketStalenessMinutes` | `30` | Minutes since a ship last read an in-use market in person before it's flagged stale. |
| `anomaly.shipConditionPercent` | `50` | A frame, reactor or engine condition under this percentage raises `ship_condition_low`; `0` switches it off. Whole or fractional percent, 0 to 100. |
| `anomaly.dedupeCooldownMinutes` | `15` | How long a fired anomaly stays suppressed. |
| `reconcile.intervalMinutes` | `5` | Minutes between full reconciles of agent-service's stored copy with the game; `0` switches the timer off (the reconcile on agent-service's start stays). Alert class: only an operator writes it. Whole minutes, 0 to 1440. |

**Scouting is priced, not switched.** `scout.creditsPerRefresh` is both the
value of a refresh and scouting's only weight. A separate weight would just
multiply against it, which is one knob pretending to be two. It can't be
measured the way mining revenue can: the cost of stale prices is the bad trades
you never see. So it's an honest policy judgment, defaulting to roughly a tenth
of a typical cycle's revenue.

**Redeploys**: bounds, defaults and classes come from the definitions in code
and are re-synced on every boot; an operator's tuned *value* survives. A knob
removed from the definitions is deleted, so no orphan lever outlives the code
that read it. A tuned value that no longer fits tightened bounds is clamped,
never left in a state the write path would reject.

---

## The work loops

Each ship runs one task at a time, resumable from its stored step. Per-ship
progress persists to Postgres after every phase change, so a restart plus a
live re-arm resumes from the last completed phase.

Every tick performs **at most one atomic action**: dispatch one command,
resolve one elapsed wait, or get one planner assignment. Never two. That
granularity is a safety property, not an optimisation: it's what lets *pause*
take effect cleanly between actions instead of killing something mid-flight.

```mermaid
flowchart TD
    T([tick]) --> A{status?}
    A -->|disarmed / aborted| X([nothing])
    A -->|armed or paused| B{mode?}
    B -->|shadow, armed| SH[score & log the decision<br/>never dispatch, confirmed cycles aside] --> X
    B -->|live| RP{replan due?}
    RP -->|yes| RR[re-score every idle ship]
    RR --> RS{was this ship<br/>one of them?}
    RS -->|yes| X
    RP -->|no| ID
    RS -->|no| ID{ship has a target?}
    ID -->|no, paused| X
    ID -->|no, armed| AS[assign a target<br/>see How it decides] --> X
    ID -->|yes| PW{paused and not<br/>mid-wait?}
    PW -->|yes| X
    PW -->|no| WE{wait still running?}
    WE -->|yes| X
    WE -->|no| AD[advance the task<br/>by one action]
    AD --> DS{aborted or switched to<br/>shadow meanwhile?}
    DS -->|yes| DC[discard result, log it] --> X
    DS -->|no| SV[save task → record what was learned → log event] --> X
```

A wait under way (a flight, a cooldown) costs no ship read: the tick returns
before it asks for the ship, armed or paused alike.

Mining, scouting and contract work are
**routines**: flat lists of named steps, written as data and run by one
interpreter. All three kinds share their travel, docking and refuelling steps, and every
one of them **tops up where it docks if the market sells FUEL** (meta#394): the
sell market, the procurement market, the scouted market. A market that does not
sell FUEL is left without a refuel attempt. A travel step also keeps a way out
(meta#456): it refuels earlier or takes a better last stop. A mining or scout
flight that has none fails without a game call, and a miner with ore aboard
goes to sell it instead (`mining_no_way_out`). Contract legs and the sell leg then fly without one.

### Mining

A ship mines an `ASTEROID`, an `ENGINEERED_ASTEROID` or an `ASTEROID_FIELD` (meta#532), never an `ASTEROID_BASE`.
The cycle counted is the way out plus the straight line on to the nearest market whose stored row lists an ore of the
asteroid's deposit trait. An asteroid whose ores no market lists is not offered (`no-buyer`). Without a deposit trait,
or with a row unread and no buyer among the rest, the way back counts as long as the way out. Asteroids are routed in
the order of their best possible score until 10 are viable; a decision records the first 10 routed, the chosen one and
`asteroidsConsidered`. A refused extraction is tried once more; refused again with ore aboard, such as on a used-up
survey, the ship goes to sell it (`mining_extract_refused`). An outage changes nothing.

Mining is a built-in routine (meta#448), each step named after its phase:

```text
TRAVEL_TO_ASTEROID  goTo assignedField
SURVEY              survey
EXTRACT             extract
(switch)            cargoFull ? TRAVEL_TO_MARKET : SURVEY
TRAVEL_TO_MARKET    goTo bestMarket
SELL                sellHold
(switch)            holdEmpty ? end : TRAVEL_TO_MARKET
```

```mermaid
stateDiagram-v2
    [*] --> TRAVEL_TO_ASTEROID: planner assigns a field
    TRAVEL_TO_ASTEROID --> SURVEY: arrived
    SURVEY --> EXTRACT: survey in hand
    SURVEY --> TRAVEL_TO_ASTEROID: not in orbit at the field
    EXTRACT --> TRAVEL_TO_ASTEROID: not in orbit at the field, hold not full
    EXTRACT --> EXTRACT: extract, wait out cooldown
    EXTRACT --> SURVEY: survey expired
    EXTRACT --> TRAVEL_TO_MARKET: cargo full
    TRAVEL_TO_MARKET --> SELL: best market chosen, arrived
    SELL --> TRAVEL_TO_MARKET: goods aboard, ship not at the market
    SELL --> SELL: sell each good this market buys
    SELL --> TRAVEL_TO_MARKET: hold still has goods this market won't buy
    SELL --> [*]: hold empty → refuel → cycle recorded, ship idle
```

The sell leg reads the stored row of every in-system marketplace, never the game (meta#532), and picks, for the good it is
selling, the buyer after which the cycle has earned the most per hour (meta#393):

```
  what this cycle already sold + price × units held − fuel units × fuel price
  ──────────────────────────────────────────────────────────────────────────
  hours since the cycle started + distance ÷ speed + dock time
```

- Speed and fuel price are the calibrated figures; dock time is the knob
  `cycle.transactOverheadHoursPrior`.
- Fuel units are the rounded distance (at least 1) times this ship's measured
  fuel per distance in its current flight mode, else every ship's in that mode,
  else what the game's rule says for the mode (BURN twice, else 1); a DRIFT
  flight always counts 1 (meta#545). A ship without a tank burns none.
- Buyers are taken in groups, and the first group with a buyer is ranked
  (meta#456): in one flight on the fuel aboard and can be left; over refuel stops
  and can be left; in one flight; over refuel stops. For a buyer over stops the
  route length counts. A mining ship outside CRUISE with a tank takes a buyer
  it can go on from before any other, where one is in reach (meta#545). A ship outside CRUISE, or without a tank, takes a
  direct flight only.
- If no buyer comes out above 0, the largest amount wins instead of the best rate.
- With no priced buyer in reach, a market that only lists the good counts at price 0, so the cheapest flight wins and
  the ship reads the price once docked.
- With no buyer in reach the ship waits where it is, logs
  `mining_no_market_found` once (`outOfRange` says how many were too far) and
  `ship_idle` fires after its usual threshold.
- A waiting ship picks again after 10 minutes (fixed), so it does not read every
  market every tick. A change of its fuel, position, cargo, flight mode or task
  row ends the wait at once.
- A market that answers the docked ship without any prices is not picked again: the ship waits there the same way
  (`mining_no_market_found`) and reads again after the 10 minutes (meta#532).

`mining_market_selected` carries the numbers the market won with. A survey can yield several goods before cargo fills, so
`SELL` sells whatever the current market buys and then re-shops for a market
that takes the rest, repeating until the hold is empty. Each extra stop costs a
real trip.

On completion the ship hands itself back to the planner, and the cycle's
takings become one mining observation, which is how the next decision gets
smarter.

### Contracts

```mermaid
stateDiagram-v2
    [*] --> CONTRACT_TRAVEL_TO_MARKET: planner assigns a contract
    [*] --> CONTRACT_TRAVEL_TO_SELL: planner assigns a contract, other goods aboard
    CONTRACT_TRAVEL_TO_SELL --> CONTRACT_SELL: arrived
    CONTRACT_SELL --> CONTRACT_TRAVEL_TO_SELL: this market buys none of the rest
    CONTRACT_SELL --> CONTRACT_TRAVEL_TO_MARKET: other goods sold
    CONTRACT_TRAVEL_TO_SELL --> CONTRACT_TRAVEL_TO_MARKET: no sale possible, room left
    CONTRACT_SELL --> CONTRACT_TRAVEL_TO_MARKET: sale failed, room left
    CONTRACT_PURCHASE --> [*]: deadline passed, contract released
    CONTRACT_TRAVEL_TO_SELL --> [*]: no buyer, hold full, contract released
    CONTRACT_PURCHASE --> CONTRACT_TRAVEL_TO_SELL: other goods fill the hold
    CONTRACT_TRAVEL_TO_MARKET --> CONTRACT_PURCHASE: arrived
    CONTRACT_PURCHASE --> CONTRACT_TRAVEL_TO_DESTINATION: refuelled, bought what fits
    CONTRACT_TRAVEL_TO_DESTINATION --> CONTRACT_DELIVER: arrived
    CONTRACT_PURCHASE --> CONTRACT_TRAVEL_TO_MARKET: something to buy, ship not at the market
    CONTRACT_DELIVER --> CONTRACT_TRAVEL_TO_DESTINATION: goods aboard, ship not at the delivery point
    CONTRACT_DELIVER --> CONTRACT_TRAVEL_TO_MARKET: units still owed, or hold empty
    CONTRACT_DELIVER --> CONTRACT_FULFILL: everything delivered
    CONTRACT_FULFILL --> [*]: fulfilled, ship idle
```

Right before every assignment decision, any contract not yet seen is discovered
and evaluated: for each in-system market selling the deliverable, fuel-aware
route through it to the destination, `profit = payment − procurement − travel`.
The reachable market with the highest profit is the contract's (meta#462), and
it is bought there. A ship that the markets of the pass show cannot get away
accepts nothing (meta#500).
Travel counts every trip the load needs with the ship's hold (meta#465): ship to
market to destination, then back and forth for each further load. The estimate
uses the one price the goods have when the contract is evaluated.
The prices are the stored market rows, at any age (meta#480); only a market
nobody has stored is read from the game, and `contract_evaluated` says when the price was read.

No purchase and no sale (mining, contract) is larger than the market's trade volume:
it is split into batches, one a tick, and the rest follows. The reserve floor is checked
before every purchase (see "Never at a loss" for a contract's). A market that shows no trade volume is traded
with in one go; construction buys nothing there.

Anything clearing `contract.minProfitThreshold` is accepted on the spot, unless
its cost would take the credits below `credit.reserveFloor`: the balance plus the
advance, less what assigned and accepted but unworked contracts have still to
buy, less this contract's cost. Such a refusal is logged with
`reason: "reserve-floor"` and is final, but the offer can be accepted by hand
(the contracts read shows it as `reserve-floor`).

This runs **inline, not as a background job**. An earlier version used a
background scheduler and it raced the planner: a freshly discovered,
higher-scoring contract could lose to mining purely for being mid-evaluation.
A discovery failure is logged and ignored rather than blocking mining;
contracts are additive, never a dependency.

A ship that takes a contract with other goods aboard sells them first (meta#452), at the market mining would choose.
It never sells the contract's good, also not above what is owed. Only a buyer it can leave again counts. While it has
room, or some of the good to deliver, no trouble with a sale holds it up: it keeps the rest and works the contract.
A sale failing for a passing reason (5xx, timeout, 429, a rejected credential) is tried three times first.
With neither and no buyer, the contract is released, and for an hour the ship takes none while the same goods fill its
hold. Nothing is jettisoned. Before every purchase, a contract whose deadline has passed is given back, not bought for
(`contract_deadline_passed`), and so is one that cannot be delivered in time (`contract_deadline_unreachable`,
meta#545): the flights of every load still owed (there, and back and there for each further one) in the ship's own mode,
by the engine speed of the stored ship, for a part of a contract pays nothing. Every mode is judged so, CRUISE too. A
stored ship without a speed is judged on the deadline alone. Goods aboard stay, as above.

Each trip buys as much of the contract's good as the hold has room for,
counting only that good toward what's still owed, and loops back to the market
while units remain. The travel steps plan refuel stops for all loads still to
buy, so a ship may refuel before it leaves although this trip alone would not
need it.

Contract work is a built-in routine (meta#447), each step named after its phase:

```text
CONTRACT_TRAVEL_TO_SELL         goTo contractBuyer
CONTRACT_SELL                   sellOthers
(switch)                        noOtherGoods ? CONTRACT_TRAVEL_TO_MARKET : CONTRACT_TRAVEL_TO_SELL
CONTRACT_TRAVEL_TO_MARKET       goTo contractMarket
CONTRACT_PURCHASE               buyOwed
CONTRACT_TRAVEL_TO_DESTINATION  goTo contractDestination
CONTRACT_DELIVER                deliver
(switch)                        contractDelivered ? CONTRACT_FULFILL : CONTRACT_TRAVEL_TO_MARKET
CONTRACT_FULFILL                fulfil, end
```

### Never at a loss (meta#607)

A contract ship buys nothing where finishing the contract would lose money. Before the first batch and between batches
it judges the contract by the units still to buy at the price on the spot and the fuel of the trips left:

- **Nothing bought yet:** the whole contract, over all its loads, against the whole payment. Below 0 nothing is bought.
- **Goods bought** (`contract.goods_spent` above 0): that money is gone either way, so the rest alone, against what the
  contract still pays (the payment on fulfilling; the one on accepting is received). Buying goes on only where the rest
  costs **less** than that, also where the contract as a whole ends in a loss. Goods sold as ordinary cargo meanwhile
  count as still to buy.

It holds for contracts accepted by hand too. A row without `on_fulfilled` (recorded before this rule, and not listed by
the game since) is judged on the whole contract.

- **The price.** The first batch of a stop reads the market live (one game call). Later batches take the stored row of
  that read and judge at the highest of its price, the last price paid and the last one with its rise once more. That is
  a guess: where it says no, the market is read live once more and that price decides. A stop reads live **at most
  twice**, counted before each call, so a failed read, a restart or a repeated tick buys no further one. The second read
  also replaces a first that did not arrive (it failed, or the answer of the purchase after it was lost), or one older
  than 5 minutes (a pause, an outage, a refused purchase tried again later). With both used, what was paid at this stop
  stands in for a row that did not keep the read, while a price was seen here in the last 5 minutes (an answered read or
  purchase; a read that failed or never answered is none); after a lost answer, or with nothing seen in
  the last 5 minutes, goods aboard are delivered first, and with nothing aboard the ship waits for a newer stored row. A market that shows no price
  for the good is not bought at. So one batch can cost more than judged, where the price jumped since the read: a later
  batch, or a retry of a failed purchase.
- **The reserve floor.** Before each batch of a contract, also a half bought one, the balance (less purchases whose
  answer is not known) minus the units of the batch at the higher of the price judged at and the price last paid must
  keep `credit.reserveFloor`. The price judged at is the listed one on a live read or a stored row, else the guess
  above; a purchase whose answer is not known is counted at it too. Where the money above the floor pays less than two
  batches, a batch is bought only on a price read live just before it, also on the retry of a refused purchase (one of
  the two reads, so none may be left to confirm a later "no"). With no read left, goods aboard are delivered, and with
  nothing aboard the contract is given back (`contract_reserve_floor`), which the ship then leaves for an hour. The
  check cannot close every gap: a price that jumps between the read and the purchase, by
  another ship or anyone else, or that rose unseen where the money paid two batches, can take the balance below the
  floor by one batch times that rise.
- **Another market.** The price seen is kept on the contract and stands in for the stored row until that market is read
  anew. The ship goes to the market with the best result among those it can fly and deliver from before the deadline,
  judged on stored rows: `contract_market_changed`. Each visit rules its market out, so there is no circle.
- **Put off.** No such market. Goods already aboard for the contract are **delivered first** (the ship could reach the
  delivery point in time, or it would not have come to buy), so no unit is bought a second time; the same where buying
  keeps failing until the task would be given up. Then the contract stays accepted and the ship is free
  (`contract_put_off`, once, with the price it was judged at and the amount). Any ship takes it up again once stored and
  seen prices pass the same judgement in time; nothing is reserved for it meanwhile. It waits as `put-off` in the
  contract list. **It still holds the one free contract place, so no new contract comes until its deadline** if it never
  pays. Goods stay ordinary cargo only where the contract is over or cannot be delivered in time, or the ship was taken
  by hand (nothing records whose the goods are once its task is dropped, so another ship buys those units again).
- **The figures.** Once goods are bought, the row's expected profit and cost are those of the rest
  (`contract.rest_units`: the units they were judged over), written with every purchase and market change. The contract
  list and the planner judge such a contract anew for each ship from stored rows; where none pays, the planner still
  sends a ship, whose look at the price on the spot decides. With everything owed aboard, a ship takes it up only if it
  arrives before the deadline. The list shows the row's own figures while markets or waypoints cannot be read; where the
  row counts every unit left as aboard and no ship that may take it holds them, it shows the rest at the best stored
  price, a loss included, or no figures where there is none.
- An offer whose estimate is a loss is not accepted by the autopilot, whatever `contract.minProfitThreshold` says.

`contract.goods_spent` counts every purchase: the price the game answered, or, after a lost answer, the price on the note
once the copy shows the goods (no price on the note: nothing is added).

### A contract that can no longer be delivered (meta#601)

When a delivery or a fulfil is refused and the stored copy shows the contract past its deadline, or no longer lists it,
the contract ends for the ship (`contract_ended_undelivered`: `reason` `deadline-passed` or `missing`, the good and the
units aboard). The ship is free, and the goods are ordinary cargo that its next work sells. It takes both: a copy that
is only late never ends a living contract, because nothing ends without the game's refusal, a deadline never moves, and
the copy holds the game's whole contract list. Any other failure (`429`, `5xx`, timeout, `denied`, a rejected
credential, a refusal of a living contract, an unreadable copy) is retried as before. An open trade note is settled
first. Known limit: the planner does not count a selling detour against the deadline.

### An unclear purchase or sale (meta#606)

Before any purchase or sale is sent, the ship's row notes what is sent: good, units, market, price and time. If the
answer proves that nothing was traded (a refusal, a `429`, a request that never left) the note goes and the ship tries
again as before. Any other failure is unclear: a timeout, a `5xx`, `408`, `425`, an unreadable answer. Then **the ship
sends nothing at all** until agent-service's stored copy says what happened: the hold moved by exactly the units sent,
or a reconcile finished more than 135 s after the call. What happened is booked once, and the work goes on. A success is
checked the same way, so a lagging copy never leads to a second purchase. None of this asks the game anything.

While a trade is unclear, its money counts against `credit.reserveFloor` for the other ships (once answered, the stored
balance has paid it). While a note is open, its contract is not given to
another ship, and the ship is not planned or sent on a detour. Taking the ship and handing it back does not remove the
note. After 30 minutes of an armed autopilot waiting (in live, or in a confirmed cycle) the ship is taken out of
autopilot (`ship_manual_control_taken`, `reason: "trade_unclear"`) and the anomaly `trade_unclear` is raised. Handed
back, it goes on waiting until the copy settles the note: the 30 minutes start again at the hand-back, and if it is
still unclear then, the ship is taken and alerted once more. Nothing is sent meanwhile.

Known limits: a hand dock or flight while a reconcile runs can leave the copy with an older hold than its time says; in
shadow, a hand trade of exactly the same units without taking the ship reads as the autopilot's own.

### Trading (meta#483)

A `trade` task buys one good at one market and sells it at another. Nothing starts one yet: a pin or a press for it is
refused. What trading would do is logged in Shadow (below).

- Before each batch the selling market's stored price is asked again. It must not be older than the task's limit, and the
  batch is bought only if its expected revenue minus fuel is at least its cost times (1 + the task's margin / 100), and
  more than its cost also at a margin of 0; the fuel of the flight counts against the first batch. The price on the spot
  is the cost.
- **An assumption, not a measurement**: each of our sales lowers the selling price by the share one purchase of this
  trip raised the buying price, `(price asked now / first price) ^ (1 / purchases so far) - 1`, compounded over the sales
  before the batch, as many as the selling market's trade volume makes of the units. A price that did not rise, or no
  volume known, is no fall; a price that fell raises nothing. Each `trade_sell` event holds `unitPrice`, `unitsHeld`, `tradeVolume` and `cycle`, to measure it by.
  The buying price is read by the contract's rule ([Never at a loss](#never-at-a-loss-meta607)). Fuel is costed for the
  flight mode flown, here and when another market is looked for.
- A trip spends at most its budget and its share of the money above the reserve floor. Until the purchase is over, what is
  left of the budget is held back from other spending.
- Where buying stops with goods aboard, the ship goes on to sell them.
- Where the selling price on arrival is below what was paid, the ship looks once for a market that brings more, after
  fuel, and flies there. Else it sells where it is. Where the market no longer buys the good, it looks for another buyer,
  and waits with the goods where there is none (`trade_no_market_found`). Finding a buyer at all is not the one look.
- A batch is not decided on a price from before the ship's own last sale at that market. A live read counts only
  where it brought prices no older than five minutes, at most two per stop; after them the price is worked out from what
  the last sales got, so a fall that speeds up, or another ship trading there, is seen one batch late.
- Nothing is sold on a price older than five minutes. Where the read of the market fails and nothing newer is known, the
  ship waits with the goods and reads again after ten minutes; each such attempt is a failure, so `consecutive_failures`
  names the ship. Where the market answers without any prices, the ship waits the same ten minutes
  (`trade_no_market_found`) and sells nothing on the old prices.
- A refused refuel works as for every ship (meta#634): it flies on, and buys, only where the fuel aboard covers the way to
  the selling market, else it waits and is handed over. Nothing is refuelled before a sale, and a market that gives no
  fuel is not counted on when another one is looked for.
- An unclear purchase or sale and a universe reset are handled as for every task; a reset reports no `trade_loss`.
- **Shadow** logs `planner_shadow_trade` when the trade that would earn a ship the most per hour changes: good, both
  markets, units, both prices and when they were read, expected profit after fuel, hours, credits per hour. It is worked
  out from market-service's stored opportunities of the ship's system (no game call; the answer, or its failure, is kept
  30 seconds) and the first batch only: the free hold, both trade volumes, the share of the money above the floor, both
  prices young enough (the selling price also on arrival at the buying market), the margin, a way out of the selling
  market, no other ship trading or a contract ship still buying that good there, none of it aboard. A ship with a pin has
  no trade logged. Live does not read the opportunities.
- A trip that spent more than it earned logs `trade_loss`, which raises the anomaly of that name.
- An older release does not know a trade row: let running trades finish before rolling back a release that starts them.

### Asking for the next contract

The game holds at most one contract at a time, offered or running. When it holds none, and `contract.taskWeight` is
above 0, the autopilot asks for a new one with a ship that is already at a waypoint where a faction is present, docked
or in orbit, whatever that ship is doing. The call costs nothing and the ship's task goes on. A ship flown by hand is
never used.

With no ship there, one ship is sent to the nearest faction waypoint **with a marketplace** in its own system, as an
ordinary scout task: the market is priced on arrival and the ship is planned as usual afterwards. A scout already on its
way is awaited. Else the nearest scout goes, a busy one when its stop ends; else the nearest idle ship that is not pinned
or is pinned to scouting. A ship is never taken off its task for this (a busy scout goes when its stop ends), a ship under manual control or pinned
to mining or contracts is never used, and
the way must pass the fuel and reserve-floor checks of scouting. `scout.creditsPerRefresh` does not switch this off;
`contract.taskWeight` 0 does. If nobody can go it waits and says why.

- **Live** asks by itself. **Shadow** only says that it would, and with which ship; one press
  (`POST /autopilot/contracts/negotiate`) sends that one request. Paused, aborted and disarmed send nothing.
- A declined offer keeps the one place until its accept deadline. Nothing is accepted to free it. It is judged again
  (meta#463) when Live has an idle ship that may take contracts and a market of the offer's system was read since the
  last time, from the stored prices only, and accepted if it now passes `contract.minProfitThreshold` and
  `credit.reserveFloor`. The contracts read shows the latest figures; `contract_evaluated` is written again only when
  they differ. Past its accept deadline it stays as it is, and at `contract.taskWeight` 0 it is not accepted.
- While the stored contracts cannot be read, or may lag behind an accept, nothing is asked.
- After a request the game refused, the next one waits 5 minutes. After one whose outcome nobody saw, or whose offer is
  missing from the stored list, it waits 5 minutes and until the stored copy has been reconciled more than 135 s after
  the request.
- The offer is an ordinary one, accepted or declined by the rules above.
- At `contract.taskWeight` 0 a new offer is not judged: nothing is recorded, accepted or read from a market for it. It is
  judged once the weight is above 0. Contracts already accepted are refreshed and worked as before.

The contracts read says which state applies (`nextContract`), and each request and refusal is an event
(`negotiation_ship_sent`, `negotiation_sent`, `negotiation_offered`, `negotiation_refused`, `negotiation_unclear`, and
`negotiation_shadow` in Shadow). Shadow moves no ship for this; it names the ship that would have to fly.

### Scouting

Scout work is a built-in routine of two steps, each named after the phase the
ship is in while it runs:

```ts
do: [
  { SCOUT_TRAVEL:  { call: "goTo",       with: { place: "assignedMarket" } } },
  { SCOUT_REFRESH: { call: "readMarket", with: { place: "assignedMarket" }, then: "end" } },
]
```

The vocabulary (`do`, `call` with `with`, `switch` with `when`/`then`, the flow
directives) is borrowed from the CNCF Serverless Workflow DSL 1.x. The service
is **not a conformant runtime**: a task type outside that subset is refused at
load, as is an unknown action, condition, place or jump target, and a bad
routine stops the service at startup. An action does what the game requires of
it first, so a routine never says orbit, dock or wait: `goTo` leaves the dock
and waits out the flight, `readMarket` includes the dock and the fuel top-up.
There is no route, table or knob for routines.

One limit: the phase after a flight is still picked by a fixed table in
`taskFsm.ts`, not by the routine, so while that table exists a `goTo` has to be
followed by the step the table names. Load refuses anything else, except in the
scout routine, which the spin guard's test still loops through a flight.

```mermaid
stateDiagram-v2
    [*] --> SCOUT_TRAVEL: planner assigns a market
    SCOUT_TRAVEL --> SCOUT_REFRESH: arrived
    SCOUT_REFRESH --> SCOUT_TRAVEL: ship not at the market
    SCOUT_REFRESH --> [*]: docked, refuelled, prices read in person, ship idle
```

Market prices age, and a planner deciding on stale prices decides blind.
Scouting scores "go refresh that market" against real work. A market's value
grows linearly with staleness and drops to zero the moment it's refreshed, so
the planner rotates through markets on its own; no cooldown or round-robin is
needed. A market never seen is treated as ten thresholds stale: high priority,
but finite. A market another ship's scout task already targets is left out, so
two scouts do not fly to the same one (meta#458).

**Freshness is one store**, written whenever a ship of ours reads a market
*while docked there* and gets prices (meta#460): a scout's refresh, or a miner pricing the market it is
about to sell at. SpaceTraders only reports trade goods to a ship that is
present, so that is the only read that actually refreshes anything; the sell
leg's comparison of every market from afar is a cache read and doesn't count.
The docked read takes market-service's stored prices where they were read less than
60 s ago, else it asks for a live one. A scout
that is there and still gets no prices holds the market out of scouting for an
hour (in memory, so a restart forgets it), after which it ages from the attempt.
The planner scouts against this store and the `market_stale` alert reads it
too, so a market the miner just sold at is fresh to both, and neither can call
stale what the other calls fresh.

### When a target keeps failing

`mine.failureRetryLimit` answers exactly one question — "is this target not
working out?" — and most failures are no answer to it. Every failure is
classified once, where it happens, and how long the ship persists with its
target follows from the verdict:

| Verdict | What it means | Patience |
|---|---|---|
| `rejected` | The game understood the action and refused it in this state: cooldown, wrong nav status, not enough credits | `mine.failureRetryLimit` |
| `malformed` | We asked for something the service would not accept or could not find: a bug, a stale config, a waypoint that is gone | `mine.failureRetryLimit` |
| `internal` | Our own code threw — a corrupt task row, a contract that vanished | `mine.failureRetryLimit` |
| `unavailable` | The request never reached the game: network, timeout, 5xx, gateway backpressure | 100× that |
| `credentials` | A credential was rejected or refused: auth-service would not mint our machine token (`unknown-caller`, our caller secret), ours by the service we called (`401` `a bearer token is required` / `invalid or expired session`, or the scope `403` `this action requires a scope this session does not carry`: our token lacks a scope auth-service should grant), the gateway's injected agent token by the game (a relayed `401`), or st-gateway holds no SpaceTraders credential (`503 SpaceTraders credential not configured`) | 100× that |
| `denied` | The game refused us access and the service relayed its `403` unchanged: `Agent does not own or cannot access ship X`. A ship symbol left stale by a universe reset; the credential is fine and an operator fixes the configuration | 100× that |

The first three are evidence about the target. The last three are evidence about
the fleet's plumbing or configuration, and are counted on their own tally, so an
outage never eats into the patience the next real refusal needs — otherwise a
fleet coming back from one would abandon every target at once, on the first
"ship is in transit" of the recovery.

`credentials` and `denied` are told apart by the message, not the status: an
introspecting service answers a `403` of its own only with the family's scope
sentence, and any other `403` is SpaceTraders' answer relayed unchanged
(meta's `docs/design/upstream-errors.md`). Every migrated service's
introspection `503`, `the authentication service could not process this
request`, stays `unavailable`: auth-service is down or restarting, which
fixes itself. So does any machine-token failure other than `unknown-caller`
(the center slow, down or answering oddly); no request is made, so no
upstream status is ever consulted for it.

A fleet read the game denies (agent-service's ship list after a universe reset)
never spends any budget at all: it fails `getShips` before any task runs, and that
failure is only logged (`mining_tick_error`, `failureKind=denied`, no ship) every
tick; a sustained run raises `repeated_denied`.

100× is 300 ticks at the default retry limit: at least 25 minutes, nearer 75
against a service that hangs rather than refusing (a tick that waits out the
15s call timeout is still one tick), and hours if the limit is raised. Any of
those outlasts a deploy, a restart or a credential refresh, which is all it has
to do. It is a finite number rather than "wait forever" because an upstream can
be permanently broken in a way that looks transient, a market whose read always
fails for one, and a scout with no cargo aboard would otherwise sit on that one
waypoint for the rest of the run.

A dead contract is the exception to the next rule
([meta#601](#a-contract-that-can-no-longer-be-delivered-meta601)). Reassignment resets the ship for a fresh assignment, **unless it's holding
cargo it hasn't disposed of**, in which case it keeps retrying rather than
stranding it — true whichever verdict applies. An abandoned contract is
released back to the pool rather than left claimed by a ship that gave up. A
target abandoned on refusals, or on errors of this service's own (not on an
outage or a `404`), is not offered to that
ship again for one hour (meta#457).

Every failure is logged as `mining_tick_error` carrying its verdict, and a
failed tick no longer touches the task's `updated_at` — a failure is the
absence of progress, and stamping it there was hiding a stuck ship from the
one check whose job is to notice one.

---

## Autopilot lifecycle

```mermaid
stateDiagram-v2
    [*] --> disarmed: first start (nothing persisted)
    [*] --> armed: restart while armed (shadow; live comes back as shadow)
    [*] --> paused: restart while paused (shadow; live comes back as shadow)
    [*] --> aborted: restart while aborted
    disarmed --> armed: arm
    armed --> paused: pause
    armed --> aborted: abort
    paused --> aborted: abort
    paused --> armed: arm
    aborted --> armed: arm
    armed --> armed: arm (re-arm, e.g. switch live ↔ shadow)
```

| Status | What the scheduler does |
|---|---|
| **disarmed** | Nothing. Nobody has ever armed it. |
| **armed** | Full progression: assigns targets, dispatches actions, replans. |
| **paused** | Lets an already-dispatched wait finish and be recorded, then stops dispatching. Never starts a new action, an assignment or a contract acceptance. Each ship task read says which ships are still moving (`pauseState`, see the API section). Resume continues the same task row. `POST /autopilot/pause` answers once the unit of work in flight (one ship's step, or a replan) has finished; every later ship of the walk only resolves a recorded wait. |
| **aborted** | Stops immediately. An action already in flight can't be un-sent, so its result is discarded and logged as such, not applied. |

Arming is valid from any status, including after an abort, and is the only way
to switch between live and shadow mode.

**Restarts.** Status and mode are persisted on every transition, so a deploy no
longer disarms the autopilot. What a restart brings back is everything except
**live**: an autopilot that was armed or paused live comes back armed or paused
in **shadow** — it keeps planning and logging, and dispatches nothing — and
raises one `autopilot_resumed_in_shadow` anomaly, delivered through the usual
webhook: *"autopilot resumed in shadow after restart; was live; re-arm live to
continue trading"*. The alert also names who last wrote the state and when, so a pause or abort
that failed to persist is not mistaken for a session that was trading.
Trading resumes only when someone re-arms live. Shadow,
aborted and never-armed come back as they were, with no anomaly, since nothing
was lost. Any restore that brings the autopilot back armed or paused logs a
lifecycle event (`armed` or `paused`) with actor `system:restart`, so the event
log shows the restart, not the operator, did it. Because the downgrade is
written back, a crash-looping process raises the anomaly once, not per boot.
The rule fails closed by shape: armed or paused always comes back in shadow
whatever the stored mode says, and a status it does not recognise comes back
disarmed.

**Shutdown.** On `SIGTERM` or `SIGINT` the service refuses new arm, pause and
abort requests (`503`) and waits for accepted ones to persist, stops every
scheduler after its in-flight tick, closes the HTTP server after its in-flight
requests, then closes the Postgres pool and exits `0` — or exits `1` if any
step failed or the whole thing took more than 8 s. Shutting down is not an
abort: it writes nothing, so the next process restores what the operator left.
This covers `docker stop` (the deploy runs `docker stop -t 9` before replacing
the container) and a host reboot, and nothing else: `docker rm -f` or
`docker kill` is SIGKILL. A tick cut off by the deadline loses at most that
tick's write; the lifecycle row is closed first and is never at risk.

**Watched from outside.** While armed, the [heartbeat](#api) turns `503` once no tick has completed for 5 minutes.

---

## Replan

Assignment normally happens ship-by-ship as ships free up. A **replan**
re-scores every *idle* ship when something changes that could change the answer.

| Trigger | Reason logged | When it runs |
|---|---|---|
| Any knob write | `knob_change` | Once `replan.debounceSeconds` has passed since the last replan |
| Any new anomaly | `anomaly` | Same debounce |
| `POST /planner/replan` | `manual` | Same debounce |
| Periodic fallback | `interval` | `REPLAN_INTERVAL_MS` after the last replan, or after arming |

All triggers share one debounce clock, so a storm of knob changes coalesces into
a single replan.

**Running work is never preempted.** A replan only touches ships with no
assigned target, and only for ships of agent-service's stored copy: a
`ship_task` row for another ship is never planned and never deleted.

**A ship that is gone** (scrapped, meta#372): a live tick, armed or paused, ends
the task of a row whose ship is no longer in the stored copy and logs
`gone_ship_task_dropped`. A contract still in the copy and inside its deadline is
offered again, a fulfilled one is recorded as fulfilled, and any other stays
`assigned` and is never offered. An empty ship list releases nothing, and in shadow
mode only a row with a confirmed cycle is ended.

Five identical `denied` failures in a row from one run log
`repeated_denied_tripped`, which the anomaly checker turns into one
`repeated_denied` anomaly (so it follows the usual dedupe cooldown and
delivery). The runs (meta#198): one per ship for a ship's step (reset only by
that ship's clean step), one for the tick's fleet read, one for the replan (an
idle ship's failed assignment inside a replan counts there, and the replan goes
on to the other idle ships). Only
a clean outcome of the same run re-arms it, as does a pause, abort or re-arm. A failure that never clears trips again at every fifth
repeat, and the cooldown dedupes those. The runs count
separately, so one incident that fails several can page once from each, by design. That pages in about 25s for a failing tick (5s
interval) and about 20 minutes for a failing replan (one per
`REPLAN_INTERVAL_MS`, 5 min). Tasks are kept short and bounded, one mining round trip or one
delivery leg, so a stale assignment costs minutes at most. Abort is the only
interrupt.

---

## Shadow mode

Arming with `mode: "shadow"` runs the full scoring cycle every tick and logs a
would-be decision as `planner_shadow_assignment` when it changes (kind or
target), never on a repeat; the first tick after an arm, switch, pause or
restart logs one. Replay sees one shadow row per change, not one per tick. It
never writes task state and never dispatches a ship action (meta#305).

Switching between shadow and live always requires an explicit re-arm, so nobody
drifts from dry run into live dispatch by accident.

**Confirmed cycles** (meta#484). The one exception to "never dispatches": a ship
with a running confirmed cycle is driven in shadow as Live would drive it, until
that one cycle ends (a mining run, one contract delivery with its fulfil, or one
scout read). The operator confirms it with `POST /autopilot/ships/:s/cycle`;
every other ship is only previewed. At most one purchase is sent per
confirmed cycle: if its answer is lost, nothing is bought again until the
stored copy shows what happened ([An unclear purchase or sale](#an-unclear-purchase-or-sale-meta606));
it delivers the goods that arrived, and buys once more only if none did. Pause holds it, re-arming shadow goes on. Abort and a restart
interrupt it: nothing is sent until the operator confirms again. Confirming the
same work continues it (same identity, never a second purchase; it goes on to
the delivery or the fulfil where the goods aboard or the game say so);
confirming other listed work ends it first (a contract still live is released
with what was delivered kept, a fulfilled one recorded, any other stays
`assigned`; goods stay aboard). What that contract had yet to buy does not count
against the reserve floor for the work that replaces it. Arming live
takes the task over. Every confirmation logs `cycle_confirmed` `{ shipSymbol,
kind, target, cycle, actor, continued }`, every end `cycle_ended`
`{ shipSymbol, cycle, outcome }` with `completed`, `failed`, `taken`,
`ship-gone`, `replaced`, `taken-over-by-live` or `out-of-range` (the ship
cannot fly to the delivery point, meta#490). In shadow, the tick itself
drops the task of a manual or gone ship only when it holds a confirmed cycle
(taking a ship drops its task in every mode).

---

## Watching for trouble

Eight checks run on a fixed interval, independent of whether the autopilot is
armed. A broken ship stays worth reporting while an operator investigates.

| Check | Fires when |
|---|---|
| `ship_idle` | A ship's task hasn't progressed in N minutes (while armed and live), checked for each ship of the stored copy. A ship with no task (the idle pool) and a manual ship never fire it. Time inside a flight or cooldown it was told to wait out doesn't count, so a long transit never pages. That includes a flight the task did not start (a ship handed back mid-flight): the stored copy says when it lands or landed, and the idle time counts from there. |
| `earnings_stalled` | The money stopped: the autopilot's earnings of the newest hour collapsed against its own history, **or** credits show no net increase across a window, **or** nothing sold at all for a window while the fleet was meant to be working. |
| `consecutive_failures` | One ship (any ship of the stored copy) accumulates N consecutive failures. |
| `error_rate` | The error fraction of recent mining events exceeds a threshold. |
| `market_stale` | A market the sell leg priced in the last 24h hasn't been read in person by a ship within N minutes (or ever). |
| `ship_condition_low` | The stored copy shows a ship's frame, reactor or engine under `anomaly.shipConditionPercent` (meta#527). Every ship of the copy, manual or idle too, one problem per ship naming the worst part. Exactly at the threshold is not under it. A part without a condition is not judged, and an unreadable copy raises nothing. Nothing is repaired, no ship changes its work and it asks for no replan. |
| `trade_unclear` | A purchase or sale stayed unclear for 30 minutes and the ship was taken out of autopilot ([An unclear purchase or sale](#an-unclear-purchase-or-sale-meta606)). |
| `trade_loss` | A trading trip sold for less than it paid ([Trading](#trading-meta483)). |
| `refuel_refused` | The game refused a refuel a ship cannot go on without, and the ship was taken out of autopilot (meta#634): after ten minutes of refusals, asked once a minute, where the fuel aboard does not cover the way its work needs (way out included); or at the usual failure limit where it does but the flight is refused too. A refused refuel the ship can do without is passed over. |
| `repeated_denied` | The fleet scheduler saw the same `denied` failure five times in a row from one source (replan or tick). One anomaly per ship per dedupe cooldown. In live mode the fifth denial of a ship's own action also takes the ship out of autopilot (see the take route, meta#137). |

`earnings_stalled` is not raised while at least one ship works on a construction site and no ship has work that earns (mining, siphoning, contract, trading; a scout earns nothing), as the operator asked (meta#589). A ship with a place on the site counts as working there for 10 minutes after its last cycle.

`earnings_stalled` covers three readings of one problem, reported in
`detail.reasons` and separately tunable. `profit_drop` and `credits_flat` were
once separate checks; a fleet that stops earning trips both, so paging twice
made the digest look busier than the fleet was.

`profit_drop` reads agent-service's ledger (`GET /earnings?hours=6`, meta#476)
and judges the autopilot's own money: each hour's net less what was bought or
sold by hand and what nothing says. The newest hour is compared with the mean
of the other hours the ledger covers (at least two, mean above 0). A read that
fails or times out (5 s), or an answer it cannot understand, raises nothing and
logs `earnings_read_error`; the other two readings judge as before. A load
bought now and paid later can push the newest hour below the line: that raises
a problem entry and stops nothing. After a universe reset it is silent for
about 3 hours.

The third, `no_earnings`, exists because the other two compare the fleet only
against its own recent history. A fleet that has been dead long enough for
that history to reach zero has nothing left to fall below, so the alarms used
to go quiet at roughly the six-hour mark, exactly when an outage stopped being
transient. A fleet left **paused** was worse: `ship_idle` and the credit
snapshots both require armed-and-live, so nothing watched it at all.
`no_earnings` measures against zero rather than against history, and counts
paused as "meant to be working", so neither case can switch it off.

```mermaid
flowchart LR
    I([every ANOMALY_INTERVAL_MS]) --> S[snapshot credits<br/>if armed & live]
    S --> C[run the seven checks]
    C --> D{fired within<br/>dedupe cooldown?}
    D -->|yes| Q[suppress]
    D -->|no| P[(persist anomaly)]
    P --> R[request a replan]
    P --> W[POST to webhook<br/>3 attempts, backoff]
    W -->|2xx| OK[mark delivered]
    W -->|all failed| NO[count the attempts,<br/>keep the record]
```

Each anomaly is **persisted before** delivery is attempted, so a webhook outage
never loses the record. Later ticks retry undelivered anomalies detected in the
last hour (longer when `ANOMALY_INTERVAL_MS` is slow, so every round fits);
older ones stay in the digest only, so configuring a webhook on a deployment
that ran without one does not page its whole history. A `429` waits for its
`Retry-After` (capped at 5 s) and ends that tick's sending; the rest waits for
the next tick. A shutdown cancels a round in progress. Repeat firings of the
same condition are suppressed for
`anomaly.dedupeCooldownMinutes` rather than paging every tick a problem stays
open.

With `ANOMALY_WEBHOOK_FORMAT=telegram` the page is one Telegram message per
anomaly, sent by a bot through the Bot API's `sendMessage` to
`ANOMALY_TELEGRAM_CHAT_ID`. Its summary reads only fields picked per type and
accepts a string only if it is a short plain token (ship symbol, waypoint,
phase), so upstream error text, URLs and free-text messages never reach the
chat, and nothing in it can mention anyone or read as a bot command. It is
sent as plain text (no `parse_mode`) with link previews off. A type with no
summary is sent as its name alone; the full record stays in
`/anomalies/digest`. Telegram's own 429 (`parameters.retry_after`) is treated
like `Retry-After`, and a `200` without `"ok": true` is not a delivery.

A failed attempt logs one line: anomaly id, attempt, HTTP status and
Telegram's `error_code`, or the network error's class and code. Never the URL
(it holds the bot token), an error message, or a response body.

One anomaly is not raised by a check: `autopilot_resumed_in_shadow`, written by
a restart that refused to resume live (see [Autopilot
lifecycle](#autopilot-lifecycle)). It is recorded at boot and paged by the
first anomaly tick through the same redelivery path a missed page takes, so it
triggers no replan.

### Acknowledging a problem

The operator can say "seen, expected" about one problem: the anomalies of one
`dedupeKey` (meta#513). Every digest anomaly carries `acknowledgement`
(`{ actor, at }` or `null`), public like the rest of the digest. It holds as long
as the problem goes on: no more than 60 minutes (the digest's default window,
the end included) between two firings. After a longer pause it is a new problem,
not acknowledged, also on a wider window where the old firings keep their mark
until the new problem is acknowledged. Only a key the digest lists now can be
acknowledged (`404` otherwise). Detection, dedupe and webhook delivery never
look at it. Both changes are logged (`anomaly_acknowledged`,
`anomaly_acknowledgement_withdrawn`). With
`anomaly.dedupeCooldownMinutes` at 60 or more, a condition that lasts fires too
rarely to count as going on.

### Retention

Another background loop (meta#42) keeps `event_log` and
`flight_observation` (meta#392) to a fixed **30 days** (`RETENTION_DAYS`; deliberately not a knob, so nothing can
shorten the audit trail at runtime). Each tick (`RETENTION_INTERVAL_MS`,
default one minute) deletes at most 5,000 rows per table, oldest first, so a
first run over months of backlog is many short deletes spread over hours, never
one long lock. An acknowledgement goes once its `dedupeKey` has not fired
for as long. It runs whatever the autopilot is doing, shadow included — it
is housekeeping, not a game action. A failed prune of one table is logged and
retried on the next tick; it stops neither the other tables' prunes nor any
other loop.

`flight_observation` rows simply go once older than 30 days. In the event log it never takes what something still reads. Rows go only when they are older
than the **horizon**: 30 days ago, or the oldest row of the newest page if that
is older.

- 30 days is far behind the longest window read from the event log (the
  digest's 7 days; every anomaly window, whose knobs top out at 48 hours), and
  a test fails if a reader's window outgrows it;
- the newest page — 1,000 events, the most
  `GET /autopilot/events` serves — stays whatever its age;
- the newest `agent_credits_snapshot`, `armed`, `paused` and `aborted` before
  the horizon stay too, because "the balance at or before this moment" and
  "when was the fleet last armed" have no lower bound in time. A fleet armed
  two months ago is still known to be armed since then.

Both deletes reach old rows through time indexes; a test checks the query
plans.

`npm run replay -- --since` can only reach back as far as the event log does.

### After a game reset (meta#352)

SpaceTraders resets the universe now and then, and everything this service
measured in the old one is then wrong: market prices and visit times, mining
yields, flight and dock times. Once a minute (`RESET_CHECK_INTERVAL_MS`, fixed, plus one
poll at start) a loop reads auth-service's public `GET /auth/v1/status` for the
game's `resetDate`. A date **later** than the stored one empties
`market_intel`, `mining_observation`, `travel_observation`,
`flight_observation` and `dwell_observation` (and the construction tables, setting every number of ships back to 0) in one transaction, stores the new date and appends a `universe_reset_dropped` event
(old and new date, rows deleted per table; it is in the digest). The tables
refill by the normal path (scouting, mining, flying) and the planner scores on
its cold-start priors until they have. The check makes **no SpaceTraders
request**, asks for no replan and no reconcile; it sends no credential.

A drop for a date seen to change (not the first run) also ends every ship task of the old universe (meta#634): the next tick
while armed or paused, in Live or Shadow, idles each one (`universe_reset_task_dropped`),
ends its confirmed cycle and forgets an unclear trade. The contract of an ended task is freed, or ended, once agent-service has reconciled since the reset was seen.

- The status URL is `AUTH_INTROSPECTION_URL` with its trailing `/introspect`
  replaced by `/status`; a URL not ending in `/introspect` refuses to start.
- An answer that is not a readable date (any non-200, a slow or oversized body,
  `resetDate` missing, null or blank) changes nothing. An **older** date than the
  stored one keeps the store. The date is compared as an instant, so the same
  moment written in another RFC 3339 form never drops anything.
- **First run** (nothing stored yet, the first poll after this shipped): the
  date is stored, and the five tables are dropped only if one of them holds a
  row **older than that date** (`market_intel.last_refreshed_at`,
  `mining_observation.observed_at`, `travel_observation.observed_at`,
  `flight_observation.observed_at`, `dwell_observation.observed_at`). First-run
  detection keys on those row timestamps: it cannot see a reset that left no
  older row behind, and a reset before the first poll is caught only through
  such a row.
- Not touched: `ship_task`, `contract`, `event_log`, `anomaly`, `knob`,
  `copy_difference_cursor`. Those are other stores' business
  (the copy of ships and contracts is agent-service's).

---

## Replaying decisions

Every planner decision logs the inputs it used: each candidate's distance, the
calibrated model, every knob value. Since scoring is pure arithmetic over
exactly those inputs, past decisions can be re-scored under different knobs
without touching the game:

```bash
npm run replay -- --set mine.taskWeight=2
```

```bash
npm run replay -- --since 6h --set credit.reserveFloor=50000 --verbose
```

It reports how many past decisions would have gone differently. **Zero flips
means the change does nothing**, which is worth knowing before you attribute a
later swing in profit to it.

| Flag | Meaning |
|---|---|
| `--set name=value` | Override a knob (repeatable, validated against the knob's real bounds) |
| `--since 90m\|2h\|7d` | How far back to replay (default 24h) |
| `--limit N` | Cap on decisions (default 200) |
| `--verbose` | Show every candidate's score rather than only the flips |

A replayed decision applies the planner's own assignability rule, not a
paraphrase of it: reachable, affordable under the reserve floor, and scoring
above zero. So replaying `mine.taskWeight=0` reports what the planner would
actually have done — assign nothing — rather than a field it would have
declined.

It replays the **choice between asteroid fields**, which is where the
field-vs-field trade-off lives. It doesn't re-derive whether a contract or scout
would have beaten mining outright; those scores were frozen from market state
at the time and can't be honestly recomputed from the log.

---

## API

All routes are under `/api/automation/v1`. `/health` is unversioned.

**Heartbeat (dead-man switch).** `GET /api/automation/heartbeat` answers `200 {"status":"ok"}` when the autopilot is not
armed, or a scheduler tick completed within the last 5 minutes, and `503` otherwise. A tick counts as completed when it
ran to its end while this process held the dispatch lock: a failing fleet read or replan, or standing by for another
instance, does not count; one ship's failed step does. Armed with no completed tick yet (or without a scheduler) is
`503`, so right after a restart it is `503` until the first tick. CloudFront does not forward this path: a timer on the
host asks the container directly.

**Limits on the public reads** (meta#533). Every public read of the database waits its turn: one read at a time per queue,
at most 40 waiting, and one more is a `503` with `Retry-After`. The queues are: events, knobs, model, metrics context and
digest together; the ship list; one ship; the contracts list; the evaluation; the hand-control verdict; construction; the ship
proposal. Callers of the ship list, the contracts list or the ship proposal who arrive while a read of it is waiting get that read's answer. The other services' own
hand-control reads, the scheduler and the operator's actions do not wait in these queues. `status` and the health reads are
not limited.

[`openapi.json`](openapi.json) describes every route of the service, with the requirement of each in `x-auth` and, as an OpenAPI
`security` requirement, the scope on the `clerk` bearer scheme (none for a public read). On every push to `main` that passes the tests, CI proposes it to the `openapi/` folder of the
[meta](https://github.com/V-M-Pioneer-Trading/meta) repository as `openapi/automation-service.json`.

**Autopilot**

| | |
|---|---|
| `POST /autopilot/arm` | `{ mode? }`. `mode` is `"live"` (default) or `"shadow"`. A stray `token` field from an older client is ignored. Valid from any status, including after an abort. |
| `POST /autopilot/pause` | Lets an already-dispatched wait finish and be recorded, then stops dispatching. Armed only. |
| `POST /autopilot/abort` | Stops immediately. An action already in flight can't be un-sent, so its result is discarded and marked, not silently applied. |
| `GET /autopilot/status` | Current status and mode (`mode` is `null` when disarmed or aborted). Never answers before the process has restored the persisted state. |
| `GET /autopilot/routines` | `{ routines }` (meta#628): for each kind of work, the steps of its routine in the order they are run. An action step is `{ name, action, place, then }`: `name` is the phase a ship's task shows, `place` is `null` where the action takes none. A decision is `{ name, cases: [{ condition, then }] }`: the first case that holds wins, `condition: null` always holds. `then` is a step's name or `end` (the cycle is over). A decision whose last case leads back to an earlier step is a loop, and its first case names the condition that ends it. This is the loaded routine itself, from memory: no store, no game call. A kind is listed because its routine is loaded, whether or not anything starts it: nothing starts `siphon` yet. |
| `GET /autopilot/ships` | `{ tasks }`: the task of every ship that has one, ordered by ship symbol (what the single read answers for each, in one request). `[]` when none has. Each task carries `unable` (meta#355, see the single read); the list makes one read of agent-service's stored copy (`GET /copy/ships`) for all of them, none when no ship has a task. |
| `GET /autopilot/ships/:shipSymbol` | One ship's phase, wait state, and cycle progress. Both ship reads carry `manual` (default `false`), `pinnedKind` (meta#192; `null` when not pinned) and `pauseState` (meta#197), as do the take and back answers, and `confirmedCycle` (meta#484): `"running"`, `"interrupted"` (a task no cycle drives outside live, one left by Live included) or `"none"`; a running cycle reads `pauseState` as live does (those writes carry no `unable`, and the pin and unpin answers neither: no copy read on a write): `"finishing"` while paused with a wait recorded (the tick will still resolve it, then the ship stops), `"waiting"` while paused with nothing to resolve (idle, between steps, or shadow mode), `null` otherwise (not paused, or manual). Every other row is driven (meta#198: the autopilot walks every ship of the stored copy); a leftover row of a ship the scheduler's last fleet read did not list reads `null` (held in memory, no extra read; before the first fleet read of a process every non-manual row counts as driven). Derived from the stored row, no game call. Both reads also carry a required `unable` (meta#355): `[{ kind, reason }]`, one entry per kind (`mining`, `contract`, `scout`) the stored ship cannot do, with the pin refusal's phrase, whatever the pin is; `[]` when the ship can do all. It comes from agent-service's stored copy, never the game: one `GET /copy/ships` per list read, one `GET /copy/ships/:s` per single read (after the row, so a 404 reads nothing), each capped at 2 s. It fails open: a copy not filled, a ship the copy lacks, a malformed entry, a refused, failing or hung read all give `unable: []` and still `200`, with no log line (the tick reports a copy outage while armed). Known limits: per process (with two replicas a standby one reads `finishing` without advancing anything); a ship in transit with no recorded wait reads `waiting`; a game call already sent when Pause lands still lands. |
| `POST /autopilot/ships/:shipSymbol/manual` | Take manual control (meta#191): sets the ship's `manual` flag, creating its row if it has none. Operator only (`403` for any other kind, the service's own machine token included); `400` for a symbol outside `^[A-Z0-9][A-Z0-9-]{0,63}$`. Logs `ship_manual_control_taken` `{ shipSymbol, actor }`; a ship already manual is a `200` with no event. Answers `{ task }` only once the unit of work in flight (one ship's step, or a replan) has finished: that step lands (as with pause), and nothing more is dispatched for the ship. From then on the autopilot skips it: no assignment, no replan, no shadow decision, no `ship_idle` or `consecutive_failures`. Take then drops the task the ship holds, in every mode (`manual_task_dropped`), so both ship reads show it idle and `manual` once take has answered; a repeat take drops again if a task is left. Cargo stays aboard, and a claimed contract goes back to `accepted`, owing what the dropped task had not delivered yet. In live mode the autopilot takes a ship itself after five identical `denied` failures of that ship's own action in a row (meta#137: a stale `MINING_SHIP_SYMBOL` or a universe reset): the same flag, the same task drop (a claimed contract goes back to `accepted`) and the same skip, logged as `ship_manual_control_taken` `{ shipSymbol, actor: "system:autopilot", reason: "repeated_denied" }` (the operator's take has no `reason`; a trade unclear for 30 minutes takes it with `reason: "trade_unclear"`, meta#606). The operator gets the ship back with back-to-autopilot; it is taken again only after five more denials. A fleet-wide denial (a universe reset with the agent kept) takes every ship, and each comes back one by one. Shadow takes only a ship in a running confirmed cycle (meta#484), and a denial from the fleet read, the planner, discovery or a replan only alerts. |
| `POST /autopilot/ships/:shipSymbol/autopilot` | Back to autopilot: clears `manual` and stamps `updatedAt`. Operator only, as above; `404` for a ship with no row. Logs `ship_manual_control_returned`; a ship not manual is a `200` with no event. First waits for the unit of work in flight (one ship's step, or a replan) to finish, then drops a task still held (left by a take whose drop failed), so it is never resumed and its contract is released by what was really delivered; the next assignment tick gives the ship a fresh task. The ship may be handed back docked or mid-flight: a mining task given to a ship docked at its field sends it into orbit first, and a task whose first step is travel to another waypoint does nothing while the ship is still flying somewhere else, then navigates it on once it has landed. |
| `POST /autopilot/ships/:shipSymbol/pin` | Pin a ship to one kind of work (meta#192). Body `{ "kind": "mining" \| "contract" \| "scout" }`; anything else (`"trade"` included, nothing assigns it) is a `400` and writes nothing. From the next assignment on the planner gives the ship that kind or nothing, never another: a pinned ship with no viable work of its kind stays idle, logging `planner_no_viable_target` (with `pinnedKind`) once per ship and pin, not every tick. A hard pin, stored with the ship's row, so it survives a restart, a replan, a pause and manual control (it applies again after back to autopilot); it ends only with `unpin`. It preempts nothing: a task under way finishes, and an assignment already decided when the pin lands stands if it is of the pinned kind and is dropped (`planner_discarded_pin_changed`) if not. Pinning a pinned ship replaces the pin; the same kind again is a `200` with no event. Creates an idle row for a ship with none. Operator only (`403` for any other kind), `400` for a bad symbol. Logs `ship_pinned` `{ shipSymbol, kind, previousKind, actor }`. Answers `{ task }`. **Refuses a kind the stored ship cannot do** (meta#320) with `409` and the reason alone as the message, and writes nothing: `cannot mine: no mining mount` (no `MOUNT_MINING_LASER*` mount), `cannot mine: no surveyor mount` (a laser but no `MOUNT_SURVEYOR*`: the mining task surveys first), `cannot do contracts: no cargo hold` (cargo capacity 0); scouting is never refused. Only positive evidence refuses: a stored ship whose `mounts` are absent or null is unknown and passes, `[]` (a probe) does not. Every pin call is checked, a repeat of the same kind too. **One read of agent-service's stored copy (`GET /copy/ships/:s`), before anything is written, never a game call** (unpin and a bad kind or symbol read nothing): a ship the copy does not hold is `404`, a copy not filled yet `503`, any other failed read `502`, so a pin needs agent-service up. A ship pinned away from contracts also never causes a contract to be accepted: contract discovery is skipped for it. |
| `GET /autopilot/contracts` | The contracts the autopilot looked at (meta#193): `{ contracts: [...] }`, in contract id order. A row for every `declined` contract whose offer is still open (in agent-service's stored copy, not accepted, `deadlineToAccept` in the future) and for every `accepted` contract no ship works yet. Per row: `contractId`, `status` (`declined` \| `accepted`), `tradeSymbol`, `destinationWaypoint`, `units`, `payment` (total), `expectedCost` (payment minus expected profit, the planner's estimate; `null` when unworkable), `expectedProfit` (`null` when unworkable), `reason` (declined rows: `unworkable`, nowhere to buy the good, `reserve-floor`, accepting would have broken the reserve floor at that moment (meta#472; rows declined before say `below-threshold`), or `below-threshold`, meaning below the minimum *when it was evaluated*: the knob may have moved since), `acceptBy` (the deadline to accept; `null` for an accepted row), `acceptable` and `notAcceptableReason` (declined rows: `not-workable`, `contracts-off` when `contract.taskWeight` is 0, or `outcome-pending` after a press whose outcome is not confirmed yet; accepted rows are `false` / `null`), `operatorAccepted`, and for accepted rows `waiting`, why no ship works it yet, checked in this order: `not-workable`, `not-live` (paused, aborted, disarmed or shadow), `manual` (every ship of the stored copy is flown by hand, meta#198), `pinned-away` (every ship the autopilot flies is pinned to mining or scout; a copy with no ships is neither), `reserve-floor` (the planner's own floor rule would refuse it), else `null`. **Stored reads only, no SpaceTraders call** (`GET /copy/contracts`, `GET /copy/agent`, `GET /copy/ships`, and `GET /copy` only when a press left a block or a contract request is `sent` or `offered` and more than 5 minutes old). The copy's own `503` (no copy yet) is answered `503`, any other failed read `502`. Public, like every read: it reads stores only, with this service's own machine token. It also carries `nextContract` (meta#511), what the autopilot is doing about the next contract: `{ state, reason, until, shipSymbol, waypoint, stamp, pressable }`. `state` is `off` (`reason`: `contracts-off`, `disarmed`, `paused`, `aborted`), `running` or `offered` (`until`: the contract's deadline, or the offer's accept deadline), `asking` (`shipSymbol`, `waypoint`; in shadow it would ask now), `waiting-for-ship` (`on-the-way`: a ship flies to a faction waypoint, named by `shipSymbol` and `waypoint`; `after-its-stop`: in Live, a busy scout goes when its stop ends; `needs-detour`: in shadow, a ship would have to fly there and nothing is sent; `no-free-ship`: nobody may go, because no ship is free, no faction waypoint has a marketplace, all refused lately, or there is no way or not enough above the reserve floor; `no-faction-waypoint`), `waiting-after-request` (`refused`, `outcome-unknown`, `offer-not-stored`; `until` is the end of the 5 minutes, null once only a reconcile is missing) or `unknown` (`stores-unreadable`; the list is still answered). `pressable` is true only for `asking` in armed shadow. No game call: waypoints and, while nobody is at a faction waypoint, stored markets are read without a token. Served only when the service has a fleet scheduler. |
| `GET /autopilot/ship-proposal` | The ship worth buying (meta#518): `{ proposal, reason, nearest, stamp, pressable, blocked, order }`. `blocked`: `disarmed`, `paused`, `aborted`, `order-open`, `outcome-pending`, `no-ship` or `null`. `proposal` (with `priceLimit` and `buyer`: `state` `at-yard`/`goes`/`after-its-stop`/`none`, `shipSymbol`, `scout`, `flightHours`): `shipType`, `name`, `yard`, `price`, `priceReadAt` (navigation-service's `X-Read-At`, else `null`), `work` (`kind`, `target`, `from`, `to`, `good`, `basis`, `paysAtMost`), `creditsPerHour`, `paybackHours`, `maxPaybackHours`, `credits`, `creditsAfter`, `reserveFloor`, `resetAt`. Without one, `reason`: `reset-unknown`, `stores-unreadable`, `no-yard`, `no-prices`, `no-free-work`, `reserve-floor`, `payback-too-long`, `reset-too-near`; with the last three `nearest` is `{ shipType, yard, price, paybackHours }`, else `null`. **Stored reads only, no SpaceTraders call;** it writes only to settle an unclear order. Public; reads wait their turn and share an answer (`503` with `Retry-After` when too many wait). Served only when the service has a fleet scheduler. |
| `POST /autopilot/ship-proposal/confirm` | `{ shipType, yard, price, stamp }` from the read. `fleet:control`, operator only. `202` with the read; writes the order, sends nothing. `409`: `disarmed`, `paused`, `aborted`, `already-sent`, `proposal-changed`, `price-changed`, `no-ship`, `busy`; also `400`, `403`, `502`, `503`. See "Buying it". |
| `POST /autopilot/contracts/negotiate` | Asks the game for a new contract in armed shadow (meta#511). Body `{ shipSymbol, stamp }`, both from `nextContract`. At most one game call; a stamp works once. Answers `{ contractId }`. Operator only (`403`). `400` (`shipSymbol and stamp are required`). `409` with the code as the message: `disarmed`, `paused`, `live`, `already-sent`, `changed` (read again), `refused`; `502 outcome-unknown` when the game did not answer; `503` while the stored copy does not exist; `502` also when a store the press reads did not answer. |
| `POST /autopilot/contracts/:contractId/accept` | Accepts a declined contract by hand (meta#193), bypassing `contract.minProfitThreshold` only: `credit.reserveFloor` still holds when the planner assigns it, and `contract.taskWeight` 0 refuses the press. Operator only (`403` for any other kind). Answers `{ contractId, status, operatorAccepted, gameCall }`; `gameCall` is true only when this press sent the game call. **At most one game call per press, and a repeat press, a retry, a second tab or a replica never makes another**: the row is locked for the press, a contract that is no longer `declined` answers its state with no call and no event, and an offer the stored copy already shows accepted is recorded with no call. Refusals before any call, as `409` with the code as the message: `busy` (more than 2 presses at once in a process, answered before any database or game work), `expired` (the offer is gone from the copy or its deadline passed; the list should be read again), `not-workable`, `contracts-off`, `outcome-pending`. After a call that ended without success (`502 outcome-unknown`: the game did not answer; `409 refused`: the game refused) no press calls the game again until a copy reconcile has settled more than 135 s after that call started (`outcome-pending`; the block is written before the call, so a crash or restart mid-call keeps it); if the reconcile then shows the contract accepted it is recorded with no call, if not a new press may call once. `404` for an unknown contract, `503` while the stored copy does not exist. Allowed while paused, aborted or in shadow: assignment still waits for live. A hand-accepted contract is assigned on the next assignment ahead of mining and scouting whatever its score (a pin to another kind still wins, manual ships are not assigned). Logs `contract_accepted` `{ contractId, payment, expectedProfit, by: "operator", actor, previousStatus: "declined", gameCall }`, once per press, and, just before the game call, `contract_accept_attempted` `{ contractId, outcome, actor, attemptedAt }` (`started`, or `refused` after a game refusal): an attempt, not a failure, so a successful press leaves one too. Served only when the service has a fleet scheduler. |
| `POST /autopilot/ships/:shipSymbol/unpin` | Releases the pin and stamps `updatedAt`. Operator only, as pin; `404` for a ship with no row; a ship with no pin is a `200` with no event. Logs `ship_unpinned` `{ shipSymbol, previousKind, actor }`. Answers `{ task }`. Makes no upstream call. |
| `GET /autopilot/ships/:shipSymbol/hand-control` | `{ shipSymbol, allowed, reason, manual, status, mode }`: may an operator act on this ship by hand now. Refused only when the autopilot is armed or paused, live or running a confirmed cycle of this ship (meta#484), and the ship is not manual; `reason` then reads `On autopilot (<status>, <mode>). Take manual control of <ship> first.` fleet-service and agent-service ask this before a hand action. Never creates a row, calls no upstream, `Cache-Control: no-store`. |
| `POST /autopilot/ships/:shipSymbol/cycle` | Confirm one cycle (meta#484), see "Confirmed cycles". Body `{ kind, target, proposal, stamp }`: the work as the evaluation listed it (`kind` `mining` \| `contract` \| `scout`), whether it was pressed as the proposal, and the ship's `stamp`. Operator only (`403` for any other kind, the service's own machine token included), `400` for a bad symbol or body. Answers `{ task }`; the press sends nothing itself. A repeat of the press that started the running cycle answers that cycle. A refusal is `409` with the code as the message, first match wins: `disarmed` (also aborted), `live`, `paused`, `outdated` (the stamp is old, or the task moved during the press), `manual`, `unknown-ship`, `already-running`, `system-not-charted`, `cannot-do`, `pinned`, `proposal-changed`, `not-offered`. It writes nothing, with one exception: a press for an interrupted contract fulfilled by hand ends that cycle and is answered `not-offered`. The checks run again at the press from agent-service's stored copy, never the game; a failed read is `503` (no copy yet) or `502`, and a locked or slow database write is `503` after 2 s with nothing written. It never accepts a contract. Served only when the service has a fleet scheduler. |
| `GET /autopilot/events?limit=` | The event log, newest first. |

**Planner**

| | |
|---|---|
| `GET /planner/knobs?class=` | Every knob, or one class. |
| `PUT /planner/knobs/:name` | `{ value }`. `404` unknown, `400` out of bounds, `403` a class this caller may not write. Logs `knob_changed` and triggers a replan. |
| `GET /planner/model` | What the planner currently believes, and whether each belief is measured or assumed. |
| `POST /planner/replan` | Requests a replan, subject to the debounce. |
| `GET /planner/evaluation?ships=A,B,C` | What each kind of work is worth to each named ship now (meta#192): `{ evaluations: [{ shipSymbol, status, pinnedKind, current, options, offOptions, stamp, proposal, unable }] }`, in the asked order, duplicates dropped. `options` has one entry per kind of work with something worthwhile (`mining`, `contract`, `scout`), best first, at most three: `{ kind, target, creditsPerHour, differencePercent }`, scored exactly as the planner scores them (`creditsPerHour` is its weighted currency; `differencePercent` is the gap to the best, one decimal, `0` for the best). A kind with nothing worthwhile is left out, so two options is a normal answer. `current` is what the ship is doing, scored the same way from where it is now (`null` with no task; its `creditsPerHour` is `null` when the target cannot be scored). `status`: `evaluated`; `manual` (the operator flies it, no options); `unknown-ship` (not in agent-service's stored copy); `system-not-charted` (navigation-service holds no stored walk of its system, no options). `pinnedKind` is always shown, and a pin does not narrow the options: they show what each kind is worth, and what the pin gives up. `proposal` (meta#484) is what the planner would assign to the ship now, `{ kind, target }`, pin and tie rules included, so it may differ from `options[0]`; `null` when it would assign nothing, for a ship with a running cycle or a Live task, and for a ship that is not `evaluated`. For a ship with an interrupted task it is that task if a press for it would be accepted, else what the planner would assign; it is also `null` for an interrupted contract task while the stored contracts cannot be read. `stamp` (meta#484) is an opaque string per ship that changes whenever a confirmed cycle of it starts, is interrupted or ends. `offOptions` (meta#484) holds what a task weight of `0` switches off, `{ kind, target, creditsPerHour }` scored as at weight 1, best first, under every other rule `options` obeys (scouting has no task weight, so it never appears there). An accepted contract the stored copy shows missing, fulfilled or past its deadline is in none of the three; if that copy cannot be read, nothing is filtered here, while the planner itself assigns no contract until it can. `unable` (meta#320) lists the kinds the stored ship cannot do, `{ kind, reason }` with the same reason phrases as the pin refusal, for every ship in the copy whatever its `status` (`[]` for a ship that can do all and for `unknown-ship`); options of those kinds are left out before the best and `differencePercent` are computed, so a probe lists only scout, measured against itself. `400` for an empty list, a symbol outside `^[A-Z0-9][A-Z0-9-]{0,63}$` or more than 100 distinct ships, before any read. **A read of stores only, no SpaceTraders call:** one `GET /copy/ships`, one `GET /copy/agent` and one `GET /systems` per request (the agent read is skipped when no ship needs scoring), and a system's waypoints only for a system `/systems` lists as charted, which navigation-service serves from its cache, plus one stored market read per marketplace there (meta#394), plus one `GET /copy/contracts` while a contract is accepted or an asked ship has an interrupted contract task (meta#484). It changes nothing: no task, no pin, no event. The copy's own `503` (no copy yet) is answered `503`, any other failed read `502`, both with fixed wording (a failed contracts read is no error: the answer is `200`, unfiltered). Public, like every read: stores only, this service's own machine token, never the caller's header; a visitor costs exactly what an operator does. Served only when the service has a fleet scheduler. |

**Construction**

| | |
|---|---|
| `GET /construction/:systemSymbol` | A system's construction site as a project (meta#588), `project: null` where there is none: the site and what it builds, per material required and supplied units, its state (`sold` with the cheapest market, the stored price, when a ship of ours read it and the least the rest costs; `no-seller`; `unknown` with the number of markets without stored prices), `supplied` in the last 6 hours, the least cost of the whole with the materials left out, and the ships set on it. Stored reads only, never a game call. |
| `PUT /construction/:systemSymbol/ships` | `{ ships: 0..5 }` (default 0). `construction_ships_changed` with the actor, only on a change. A game reset sets it back to 0. |

Ships set to a site work on it (meta#589): each buys a material the site needs at the cheapest known seller, flies there and supplies it. In armed Live they start by themselves; in Shadow each cycle is a press. The autopilot picks ships without work first, then those that earn least, never a manual or pinned one, and only where the money above the reserve floor pays the whole load and one batch more. Where the planner's pick for a ship is a contract, the ship takes it (evaluation, press and Live alike); else the site goes before its other work. `construction_ended` (`complete` or `no-seller`) says once why the ships went back. Picking reads stored data only; the site itself is read from the game by the keeper, at most every 5 minutes, with this service's own `fleet:control` token.

A material is sold where a stored market row prices it; a tie goes to the first market symbol. `supplied` comes from
changes of the stored site's counts, kept with the times of the site reads that first and last showed them. It counts up
to the site's `readAt`. `since` is 6 hours ago, or older where a rise is found after a gap (from when the earlier count
was last seen), or later where the site was first seen later; `null` where nobody read the site within the 6 hours.

While the number is above 0 and the autopilot is **armed** (Live or Shadow; never paused, aborted or disarmed), the
service asks navigation-service to read the site again: at most once per system every 5 minutes, not while the stored
read is younger than that. That is one game call, on st-gateway's background lane. It needs `universe:refresh`, which
the service's machine token does not hold yet: until auth-service grants it the call is refused (one log line, no
event), and the read shows the last stored site with its age.

**Observability**

| | |
|---|---|
| `GET /metrics/context?eventLimit=` | Recent events in one bounded response, shaped to fit an AI context window. `rollups` is always `[]` and `rollupLimit` is ignored (meta#476). |
| `GET /anomalies/digest?windowMinutes=&anomalyLimit=&eventLimit=` | Anomalies plus notable events for a window: lifecycle, terminal task outcomes, silent-degradation failures, dispatch contention, knob changes and clamps, and AI actions. |
| `POST /anomalies/acknowledge`, `/anomalies/unacknowledge` | `{ dedupeKey }`: [acknowledge a problem](#acknowledging-a-problem), or take it back. |
| `POST /events` | `{ type, detail }` for an external supervisor. `type` must start with `ai_`, so an external caller can log its own decisions but can never spoof a lifecycle or planner event. `detail.actor` is overwritten with the caller's verified `sub`. |

Invalid lifecycle transitions return `409` naming the current status.

---

## Configuration

| Env var | Meaning |
|---|---|
| `PORT` | Listen port (default `3003`) |
| `DATABASE_URL` | Postgres connection string (**required**) |
| `NAVIGATION_SERVICE_URL` | e.g. `http://navigation-service:8080/api/navigation/v1` (**required**) |
| `MARKET_SERVICE_URL` | market reads and refreshes (meta#480). Default `http://market-service:3006/api/market/v1`, right in production and in compose; a run outside them sets it |
| `AGENT_SERVICE_URL` | e.g. `http://agent-service:80/api/agent/v1` (**required**) |
| `FLEET_SERVICE_URL` | e.g. `http://fleet-service:3001/api/fleet/v1` (**required**) |
| `SCHEDULER_INTERVAL_MS` | Tick cadence (default `5000`) |
| `REPLAN_INTERVAL_MS` | Periodic replan fallback (default `300000`) |
| `ANOMALY_WEBHOOK_URL` | Where to page when an anomaly fires. **Optional** — unset means anomalies are still detected, recorded and served from `/anomalies/digest`, and only the outbound POST is skipped. A secret, never logged: for `telegram` it is `https://api.telegram.org/bot<token>/sendMessage`, with the bot token in the path (anything else refuses to start) |
| `ANOMALY_WEBHOOK_FORMAT` | Body shape the webhook expects: `generic` (default; `{id, type, dedupeKey, detectedAt, detail}`) or `telegram` (`{chat_id, text, disable_web_page_preview: true}`, no `parse_mode`). Anything else refuses to start. `telegram` sends one plain-text line (type, when, a short summary built from chosen fields per type, never the raw `detail`), capped at 2000 characters |
| `ANOMALY_TELEGRAM_CHAT_ID` | The chat a `telegram` page goes to: a numeric chat id (negative for a group) or `@channelusername`. **Required** with `ANOMALY_WEBHOOK_FORMAT=telegram`, and refused with any other format |
| `ANOMALY_INTERVAL_MS` | Anomaly check cadence (default `60000`). Keep it below `anomaly.dedupeCooldownMinutes`: `repeated_denied` is read from events inside that window, so a slower loop can miss one |
| `RETENTION_INTERVAL_MS` | Retention prune cadence, one batch per table per tick (default `60000`) |
| `CORS_ALLOWED_ORIGIN` | Browser origin allowed to call this API (default `http://localhost:3000`) |
| `AUTH_INTROSPECTION_URL` | auth-service's **full** introspection endpoint, `/auth/v1/introspect` included, used verbatim; e.g. `http://localhost:3005/auth/v1/introspect` (**required**). Must end in `/introspect`: the reset check reads `/status` beside it (meta#352) |
| `AUTH_INTROSPECTION_SECRET` | The caller secret sent to it as `X-Introspection-Secret`. Never the vault's `AUTH_SERVICE_SHARED_SECRET` (**required**) |
| `AUTH_M2M_TOKEN_URL` | auth-service's **full** machine-token endpoint, `/auth/v1/m2m-token` included, used verbatim; e.g. `http://localhost:3005/auth/v1/m2m-token` (**required**) |
| `AUTH_M2M_CALLER_SECRET` | This service's own caller secret, sent to it as `X-M2M-Caller-Secret`. It alone identifies the caller, so it is never the introspection secret (**required**) |

`CLERK_M2M_SECRET_KEY` and `DEV_M2M_SIGNING_KEY_FILE` are no longer read. Setting either logs one line saying so and changes nothing else, so a deployment can keep the old variable until it is cleaned up.

Which asteroid field to mine is **not** configured; the planner chooses it.
Tune scoring through knobs, not env vars. Every `*_MS` value and `PORT` must
be a positive number; a malformed one refuses to start rather than turning
into a timer that fires every millisecond.

## Authentication

This service verifies no token itself. auth-service is the only verifier
(auth-design.md decision 21, meta#80): every guarded request's bearer is sent
to its introspection endpoint through
[`@v-m-pioneer-trading/clerk-client`](https://github.com/V-M-Pioneer-Trading/clerk-client),
which answers with `{sub, kind, scopes}`, and the route compares that with
what it declared.

Every `GET` is public and declares `ignoreCredentials()` (a signed-out visitor can look, never touch, meta#199): the
`Authorization` header is never read there and auth-service is never called,
so the dashboard and health checks keep working while auth-service is down, and
a stale token riding along is not a `401`. Every mutating route needs
exactly one scope (auth-design decisions 20 and 22): **`fleet:control`** for
arm, pause and abort; **`planner:advise`** for `POST /planner/replan` and
`PUT /planner/knobs/:name`; **`events:write`** for `POST /events`. None
implies another, so a token holding only `fleet:control` gets `403` on the
last three. ai-service's M2M token (meta#59) carries `events:write
planner:advise` and no `fleet:control`, so it cannot arm, pause or abort.
Operator step, manual like `universe:refresh`'s: **ADD `events:write planner:advise` to the operator's existing `public_metadata` scopes** (`fleet:control agent:reset universe:refresh`); do not replace them, or the operator loses the rest. Without the two new
scopes the operator loses replan, knob writes and `/events`. The dev keypair's
default token (`meta/scripts/mint-dev-token.mjs`) carries them. The
`X-Service-Secret` shared secret it used to take is gone, and sending that header is the same as sending nothing.

| | Route | Requires |
|---|---|---|
| public | `GET /autopilot/status`, `/autopilot/routines`, `/autopilot/events`, `/autopilot/ships`, `/autopilot/ships/:s`, `/autopilot/ships/:s/hand-control` | none |
| public | `GET /planner/knobs`, `/planner/model`, `/planner/evaluation`, `/metrics/context`, `/anomalies/digest`, `GET /autopilot/contracts`, `GET /autopilot/ship-proposal`, `GET /construction/:system` | none |
| public | `GET /health`, `/api/automation/health`, `/api/automation/heartbeat` | none |
| gated | `POST /autopilot/arm`, `/pause`, `/abort` | `fleet:control` |
| gated | `POST /anomalies/acknowledge`, `/anomalies/unacknowledge` | `fleet:control` |
| gated | `PUT /construction/:system/ships` | `fleet:control` |
| gated | `POST /autopilot/ships/:s/manual`, `/autopilot/ships/:s/autopilot`, `/autopilot/ships/:s/pin`, `/autopilot/ships/:s/unpin`, `/autopilot/ships/:s/cycle` | `fleet:control`, and `kind: "operator"` |
| gated | `POST /planner/replan` | `planner:advise` |
| gated | `POST /autopilot/contracts/negotiate`, `POST /autopilot/contracts/:c/accept` | `fleet:control`, and `kind: "operator"` |
| gated | `PUT /planner/knobs/:name` | `planner:advise`; then any class for `kind: "operator"`, `policy` only for `kind: "machine"` |
| gated | `POST /events` | `events:write`, any kind |

What a caller gets back, in the `{"error":{"message":…}}` envelope, with the
package's exact sentences:

| Situation | Answer | auth-service called |
|---|---|---|
| No `Authorization`, or one that is not `Bearer <one token>` (`Bearer abc def` included) | `401` `a bearer token is required` | no |
| auth-service says the token is inactive (expired, foreign-signed, garbage) | `401` `invalid or expired session` | yes |
| Active, without the route's scope (`fleet:control` does not stand in for `events:write` or `planner:advise`) | `403` `this action requires a scope this session does not carry`: generic, the scope is not named | yes |
| A machine writing a non-`policy` knob | `403` naming the knob's class: the credential is fine, the knob is out of its reach | yes |
| auth-service unreachable, slow (1 s), erroring, or rejecting our secret | `503` `the authentication service could not process this request`, one attempt, no retry | yes |
| A path no route matches | `404` `not found` | no |

This is **fail-closed**: with auth-service down every mutation is a `503`
and nothing is armed, paused, aborted or retuned; reads carry on. There is no
local fallback, because a second verification path is what decision 10 forbids.

`AUTH_INTROSPECTION_URL` and `AUTH_INTROSPECTION_SECRET` are **required**,
with no default and no "auth optional" mode: a missing or malformed one
refuses to start, naming the variable and never the secret. The app and its
API router are `secured()`, so a route registered without a declaration also
refuses to start rather than being served.

Mutating routes stamp `detail.actor`, the caller's `sub` as auth-service
reported it (`user_…` for an operator, `mch_…` for a machine), onto the
event they write, so the audit trail records who armed, paused, aborted,
retuned or logged an `ai_` event.

### Calling out

The sibling services gate their own routes the same way, so this service is
itself a caller that has to prove who it is. Every outbound call carries one
credential header:

| Header | Carries | Answers |
|---|---|---|
| `Authorization` | This service's own machine token, fetched from auth-service and cached until half its lifetime has passed rather than per tick | "May automation-service act here?" |

Every action that can move credits also says what it was for (meta#476), so
agent-service can count it: `X-Work-Kind` (`mining`, `contract`, `scout`, or `ship` for a ship purchase),
`X-Work-Cycle` and, on contract work, `X-Work-Contract`. The route of the work goes
with them (meta#492): `X-Work-From`, `X-Work-To` and `X-Work-Good`. One cycle is one
mining run (fill and sell), one contract trip with its delivery (the last trip
includes the fulfil), or one scout assignment; it keeps its identity over
restart, pause, abort and re-arm. An accept has a cycle of its own,
`accept-<contractId>`. So has a request for a new contract, `negotiate-<stamp>`, kind `contract` with no contract id. A ship purchase (meta#518) is `ship`, cycle `buy-<stamp>`.
An action without `X-Work-Kind` and `X-Work-Cycle` counts as made by hand.

When a cycle is finished (a mining run that sold, a contract delivery, a scout
assignment), the service tells agent-service once, with the time it began
(`POST /earnings/cycles`). The report is not repeated.

"Which agent is this acting for?" is no longer this service's question:
st-gateway injects the fleet's agent token itself (auth-design.md decision 5).
The M2M token is also what st-gateway derives queue priority from — a machine
identity lands in the background lane, which is exactly where the autopilot
belongs (decision 2).

The machine token is minted by auth-service, not here (auth-design.md decision
22): this service holds no Clerk material. At startup it fetches one token,
once, before listening. A `401` from the center means
`AUTH_M2M_CALLER_SECRET` is not one it knows, so the process logs that and
exits 1; a `503`, a timeout or a refused connection logs one line and the
service starts anyway, fetching on first use. Production and local dev use the
same source; only what the center signs with differs. Verification on
the receiving end is real either way.

---

## Developing

Tests drive the real HTTP API against a real Postgres, with stub HTTP servers
standing in for the three upstream services and an injectable clock so
multi-minute transits resolve instantly. There is no mocked database layer.

```bash
docker run --rm -d --name automation-service-test-db -p 5433:5432 \
  -e POSTGRES_PASSWORD=test -e POSTGRES_DB=automation_test postgres:16-alpine
```

```bash
npm install && npm test
```

```bash
npm run dev
```

| Command | Does |
|---|---|
| `npm test` | Full suite against the Postgres above |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run openapi` | Regenerate [`openapi.json`](openapi.json) from the controllers; commit the result, CI fails on a stale file |
| `npm run build` / `npm start` | Compile to `dist/` and run |
| `npm run replay -- …` | Re-score past decisions, see [Replaying decisions](#replaying-decisions) |

How the code is laid out, the invariants each module keeps, and the testing
pitfalls to know about are in [CLAUDE.md](CLAUDE.md). Start with
[`src/scoring.ts`](src/scoring.ts) if you want to understand or change what
the autopilot optimises for.

---

## Known limitations

Everything the implementation deliberately doesn't do yet, in one place.

**Scope**

- **A reset drop is not perfectly clean** (meta#352). `market_stale` can fire for
  every market in recent use at once right after a drop (`event_log` is kept, so
  "in active use" still sees them, and `market_intel` is empty): the alerts would
  have come after `marketStalenessMinutes` anyway, the drop only brings them
  forward. Writes in flight across the drop, and the cycle tallies of a
  `ship_task` whose ship symbol is reused in the new universe, can leave a few
  old-universe observation rows behind. The drop never asks agent-service to
  reconcile, so its copy of ships and contracts follows at its own next reconcile.
- **Every ship of the stored copy, one after another** (meta#198). Each tick reads agent-service's ship list once and
  walks the ships in symbol order, one action per ship; `MINING_SHIP_SYMBOL` is no longer read (a value still set is
  ignored). Which ship takes a contract when several could is the first in that order whose best target it is, and
  in shadow mode each ship is previewed alone, so several may preview the same contract.
- **One system.** Every candidate must be in the ship's current system.
- **A contract's goods are estimated at one price** (meta#465): units times the
  chosen market's price at evaluation. A price that rises as we buy is not counted
  ([meta#472](https://github.com/V-M-Pioneer-Trading/meta/issues/472)).
- **Contracts evaluate only their first deliverable.** Multi-good contracts
  aren't supported. Only the first deliverable's `unitsFulfilled` is read back from the game (meta#279), so a contract with two
  deliverables whose first was delivered by hand shows 0 owed and is retried at `CONTRACT_FULFILL` (known limit).
  The refresh also reaches only contracts the list shows: one missing from it or expired is not refreshed.
- **Shadow mode doesn't discover contracts.** Accepting one is a real mutation,
  so a shadow preview scores only contracts already accepted; live mode would
  also have evaluated anything new on offer.

**Model**

- **Contracts evaluated before meta#459 keep the old fuel cost.** The measured
  price read about 100 times too high, and a contract's expected profit is
  frozen when it is discovered. A declined offer still open is judged again on newer prices; see `GET /autopilot/contracts`, where an offer can still be accepted by hand.
- **Fuel cost is measured only from refuels that report their transaction**
  (units and price). A response without one still refuels the ship and teaches
  nothing; `fuel.creditsPerUnitDistancePrior` stands until one does. Until then
  it is what reserve-floor checks, contract profit estimates and the sell-market
  choice use.
- **One fuel is taken to equal one unit of distance**, which holds in cruise
  flight, the mode every navigate here uses. A fleet flown in burn or drift would
  measure fuel cost per unit of distance wrongly by a constant factor. The
  `fuelUnits` field of a `*_refuel` event is market units, 100 fuel each.
- **Routing is really a reachability check.** Every waypoint is directly
  reachable from every other and legs cost Euclidean distance, so the direct hop
  is always shortest. The search only does interesting work when the direct hop
  is out of fuel range. The stops it finds are flown, one action per tick
  (meta#457), by a ship in CRUISE; in another flight mode it flies straight.
  The planner offers a contract, field or market by the same rule: one flight a
  leg outside CRUISE, BURN at twice the distance in fuel, DRIFT at 1, STEALTH at
  the distance (meta#490), the way out included, and the same figure is priced
  (meta#545). The flight mode is the operator's: the autopilot never changes it.
  Discovery judges the route as in CRUISE, so no flight mode declines a
  contract: a decline rests on the CRUISE figures over every reachable market. A
  ship in another mode accepts one only from a market it can fly every load (by
  the room left in its hold) and the way out from, at a profit there; else the
  offer stays unseen (`contract_not_flyable`, once per mode) and the tick's
  discovery goes on to the next idle ship, as it does for a stuck one. That ship
  does not judge the offer again for an hour unless it moved, its fuel, mode or
  cargo changed. Before a purchase a
  contract ship checks that it can fly to the delivery point in its flight
  mode, with a full tank too. If it cannot, it buys nothing and gives the contract back (`delivery_out_of_range`), and is not
  offered it again for a while; goods already aboard stay aboard, the contract
  stays, and the delivery leg goes on.
- **Refuel points come from the market rows** (meta#394). The planner counts a
  marketplace only when market-service's stored row for it sells FUEL, so one
  nobody has read yet is not a refuel point, and a target may look out of range
  until then. It does count as a possible way out (meta#456).
- **The sell ranking prefers one flight** (meta#393, meta#456). A dearer buyer
  behind a refuel stop is not compared with one in direct range (meta#45), and a
  ship docked at a fuel market is not refuelled before it picks again. DRIFT burns a flat amount
  per flight, so a measured rate per distance is rough there. The fuel price is
  the prior until the first refuel.
- **A field's revenue is measured, not predicted.** The model learns what a
  field *has* paid; it doesn't model deposit types, market depth, or the price
  impact of selling into the same market repeatedly.

**Operations**

- **Dispatch takes a Postgres advisory lock**, so a second replica stands by
  rather than driving the same ship alongside the first. One that takes the lock
  over from another instance dispatches nothing for 60 s (meta#424), so a call
  the old holder still has on its way can land first.
- **Retention covers the event log and flights only** ([Retention](#retention)).
  The two observation tables, `anomaly` and `contract` still grow
  indefinitely, much more slowly (one row per cycle, fired anomaly or
  contract). Observations are bounded at read time (recent rows only), so this
  is a disk concern, not a correctness one.
- **Anomalies deliver sequentially** within a tick, so several tripping at once
  against a slow webhook queue behind each other's retry budget. A delivery
  that fails every attempt is retried on later ticks, up to a bounded total,
  and then given up on.
- **A contract's expected profit is the discoverer's, adjusted per ship**
  (meta#321). The goods' price part stays frozen at discovery, because it
  depends on market prices the decision has not re-read; the fuel difference of the ship's own route and the
  cycle *time* are re-derived from each ship's own position under the current
  model, from routes already stored (no game call). A contract with no route
  from a ship is skipped for that ship.
- **`market_stale`'s "in active use" window** is a fixed 24h lookback, not a knob.
- **Scout and contract dock time is one figure.** Both kinds share it, as they
  shared one knob; a task with a flight whose distance the game did not say
  counts that flight as dock time.
- **The credits-flat half of `earnings_stalled`** reads credit snapshots that
  are only logged while armed and live, so an anomaly-only deployment with no
  fleet scheduler never gets them. Its `no_earnings` half is unaffected:
  it reads sell events, which are logged whenever selling happens.
- **A raised `credit.reserveFloor` default only reaches new deployments.** A
  knob's tuned value survives a redeploy by design, and an existing row sitting
  at the old default of `0` is indistinguishable from one an operator set to
  `0` deliberately. Existing deployments need the floor set once, by hand.
- **A pause or abort that cannot be persisted still takes effect**, answering
  `500` with the fleet already stopped; the row then says more than the process
  is doing, until the next transition or restart. The reverse (an arm that
  failed to persist) cannot happen: an arm takes effect only once committed.
- **The persisted lifecycle is one row, not one per replica.** A second replica
  restores whatever the last writer left; it does not hear about later arms,
  pauses or aborts made against the first. Dispatch is still safe (the advisory
  lock), but `GET /autopilot/status` answers per process.

See [CHANGELOG.md](CHANGELOG.md) for how this service got here, and which
`meta` issue introduced each piece.
