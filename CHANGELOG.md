# Changelog

How this service got here. The [README](README.md) describes what it does
*now*, [CLAUDE.md](CLAUDE.md) describes how the code is put together, and this
file is the provenance — which `meta` issue introduced each piece, and which
decisions were later reversed.

Issues live in the [meta tracker](https://github.com/V-M-Pioneer-Trading/meta/issues).

## Buying the proposed ship (meta#518, the press)

- `POST /autopilot/ship-proposal/confirm` (operator): one order, one purchase call, never repeated. The tick sends a ship to the yard where none is there, judges the purchase again on a fresh yard price (at most 10 % above the shown one) and buys.
- Scouts read a shipyard on their visit (one game call), so the stored prices follow them.
- The read gains `stamp`, `pressable`, `blocked`, `order`, `proposal.priceLimit` and `proposal.buyer`.
- Work label kind `ship`, cycle `buy-<stamp>`.
- A universe reset ends an open order; an unanswered purchase is held back from every buy.

## The ship worth buying (meta#518, the read)

- `GET /autopilot/ship-proposal` (public): the ship type that pays its stored yard price back soonest, by the work it would find free, or why there is none and which type came closest. Nothing is bought: confirming comes later.
- New knob `ship.maxPaybackHours` (24).
- Mining and contracts propose. Scouting and construction earn nothing; siphoning and trading are not started yet, so they propose nothing until they are.

## Contracts switched off take no new offer (meta#639)

- At `contract.taskWeight` 0 a new offer is no longer accepted; it waits until the weight is back.

## Declined offers are judged again (meta#463)

- A declined offer that is still open is evaluated again after newer stored market prices, and accepted if it now passes. Rows declined before this are judged once more.
- `fuel.creditsPerUnitDistancePrior` defaults to 0.8 (was 5). A stored 5 with no `knob_changed` event follows; any other value stays.

## Trading, the routine (meta#483)

- A new kind of task, `trade`: buy one good at one market, sell it at another. Nothing starts it yet; pin and press refuse it. A batch is bought only where it gains more than the minimum against the selling market's stored price, asked again before each batch; below the price paid the ship flies once to a market that brings more, and a loss raises the anomaly `trade_loss`. Fuel is costed for the flight mode flown; a sale is not decided on a price from before the ship's own last sale there (at most two live reads a stop that brought a price), and never on a price older than five minutes; a refused refuel holds no sale up, and nothing is bought that the fuel aboard cannot then fly to the selling market. Buying and selling use the trade note and gate of meta#606. The floor and the other spenders count a trade's open budget. New column `ship_task.trade`, unique index `ship_task_one_trade_per_market`.

## The routines can be read (meta#628)

- `GET /autopilot/routines`, public: the routines the service has loaded, step by step, for the interface to show a ship's place in one.

## Buying for a contract keeps the reserve floor (meta#638)

- A batch was judged at the listed or last paid price and charged more, so the balance could end below `credit.reserveFloor`; a market without a trade volume skipped the check. Now the price judged at (the guess with the last rise) counts, near the floor a batch is bought only on a price read just before it (still at most twice a stop; with no read left nothing is bought), an unclear purchase is counted at the price it was judged at, and a missing trade volume skips nothing.

## A refused refuel and an unclear purchase end (meta#634)

- A refused refuel no longer repeats a step for ever: the ship flies on where its fuel covers the way its work needs, way out included, else it asks again once a minute and after ten minutes of refusals goes to the operator with the anomaly `refuel_refused`. A refused flight after it ends the same way at the failure limit.
- A task with a purchase or sale that is still unclear is not abandoned at its last allowed failure.

## A universe reset ends the old tasks (meta#634)

- A ship keeps its symbol over a reset, so its task flew on to a market that no longer exists, for ever. The first tick after the reset is seen now ends every task (`universe_reset_task_dropped`).

## Siphoning gas, the routine (meta#515)

- A new kind of task, `siphon`: fly to a gas giant, siphon until the hold is full, sell each gas at the best market for it, refuel. Mining's cycle without a survey; events `siphon_*`, phases `SIPHON_*`, work label `siphon` (gas giant to market). Nothing starts it yet. Its cycles are stored apart from mining's (`mining_observation.work_kind`), and a siphoning ship counts as earning for `earnings_stalled`.

## Never buy at a loss: old prices and failed reads (meta#607)

- A price seen more than 5 minutes ago is read again before the next batch, still at most twice a stop; a read that fails does not make an old price recent (new column `ship_task.stop_seen_at`, on the ship task as `stopSeenAt`). The contracts list answers with the stored figures while markets cannot be read, counts the fuel of a BURN ship, and shows the loss of units left on a ship taken by hand. With everything aboard a ship no longer flies to a delivery it cannot make in time. A system that cannot be read gives one error line a tick.

## Work on a construction site (meta#589)

- A construction purchase reads its price by the contract ship's rule (meta#607): at most two live reads a stop, nothing bought on a price older than 5 minutes, goods aboard brought where it cannot be read again.
- In armed Live the ships work by themselves. The planner picks between the kinds as before: where its pick for the ship is a contract, the ship takes it; else a ship the site picked goes to the site, before other work. A ship serving a contract holds none of the site's places, and a put-off contract that cannot be served now keeps nobody from the site. `construction_ended` (`complete` or `no-seller`) is written once, and again only after a new number or once the material could be brought again. Evaluation and press follow the same rule, so a waiting contract is proposed before the site. Credits paid for construction material do not count as money that stopped coming in, and `earnings_stalled` is not raised while at least one ship works on a site and no ship mines or serves a contract (a member between two cycles counts for 10 minutes).
- A ship leaves a site for good on every way out: taken by hand, pinned, gone, given other work, the number lowered, the site finished, the game reset. A supply without an answer stays counted until the trade gate settles it. A supply counts as refused after two refusals, answered 404 after five; other failures do not count. A purchase is a full batch (the trade volume, or all the load still takes) or none.
- A new kind of task, `construction`: buy one material at one seller, fly to the site, supply it, in batches by the trade volume, never more than the site still needs and never below the reserve floor. Purchases carry the label `construction`. A supply is noted like a trade, so a lost answer neither supplies twice nor loses goods; a supply whose answer was lost blocks the material until the site is read again. A press starts it in armed Shadow, and in Live the autopilot itself (below).
- With ships set to a site, the autopilot picks them (ships without work first, then those that earn least) and the planner evaluation proposes a cycle to each picked ship: `proposal.kind` `construction`, `target` the site, and `construction` with `tradeSymbol`, `market`, `units`, `estimatedCost`. The press confirms one cycle (`construction_assigned`). A working ship is never interrupted. A ship counts only with an empty hold, or with nothing aboard but material the site still needs, which it delivers first. A ship is picked only where the money above the floor pays its whole load and one batch more, and is released below one batch, so money around the floor does not start and release it in circles.
- `GET /construction/{systemSymbol}` answers `project.workers` (`shipSymbol`, `phase`, `tradeSymbol`, `units`), `project.waitingFor` (`site-not-read`, `no-seller`, `reserve-floor`, `no-ship` or null) and `blockedSince` per material.
- Operator decision (2026-12-31): a lowered number delivers what is aboard and then releases; a ship that leaves a site with material aboard (site finished, material refused) goes to the operator (`ship_manual_control_taken`, reason `construction_leftover`), with one anomaly `construction_leftover` that names ship, good, units and site. Its `construction_leftover` event replaces `construction_released`, which no longer carries `goods`. Handed back, the goods are ordinary cargo.

## Never buy at a loss (meta#607)

- A contract ship reads the price on the spot and buys nothing where the whole contract would lose money, or, once goods are bought, where the rest would not cost less than the contract still pays. Then it goes to another market, or the contract is put off until a newer price makes it pay. Also for contracts accepted by hand. New events `contract_market_changed` and `contract_put_off`, waiting reason `put-off`. At most two live market reads per purchase stop. Goods bought for a contract are delivered before it is put off, and the figures of a half-bought contract are those of its rest.

## Contracts know what their goods cost (meta#607)

- Each purchase is counted on the contract, and one function now prices a contract's result for offers and for ships. No change in behaviour.

## A dead contract ends (meta#601)

- A refused delivery or fulfil of a contract that is past its deadline or gone from the stored copy ends it (`contract_ended_undelivered`) instead of being retried on every tick; the goods become ordinary cargo.

## An unclear trade is waited out (meta#606)

- Every purchase and sale is noted on the ship's row before it is sent. After an unclear answer the ship sends nothing until the stored copy shows what happened; after 30 minutes it goes to the operator with the alert `trade_unclear`.

## Ships outside CRUISE do not strand (meta#545)

- Every flight mode refuels before departure where the trip needs it, needs a way out, and has its fuel priced at what it burns. A contract is not accepted by a ship that cannot fly it in its mode, and nothing is bought for a contract that cannot be delivered in time.

## Markets come from market-service (meta#480)

- Every market read and refresh goes to market-service (`MARKET_SERVICE_URL`, default `http://market-service:3006/api/market/v1`); a system's markets are one read. A docked ship takes stored prices less than 60 s old, else reads live. `contract_evaluated` carries `procurementPriceReadAt`.

## A new contract is judged on the stored market prices (meta#480)

- Contract discovery takes the stored market rows, at any age, and reads live only a market nobody has stored. A live read from afar carries no prices and wiped the scouted ones.

## A worn ship is a problem (meta#527)

- New anomaly `ship_condition_low` and knob `anomaly.shipConditionPercent` (default 50, 0 = off), from the stored ship copy.
- It asks for no replan, unlike the other anomalies: no ship changes its work because of wear.
- Nothing is repaired. Automatic repair waits for observations of what a low condition costs.

## A construction site is a project (meta#588)

- New `GET /construction/:system` and `PUT /construction/:system/ships`; new tables `construction_setting`, `construction_sample`. No ship works on a site yet (meta#589).

## No trade is larger than the market's trade volume (meta#472)

- Purchases and sales are split into batches of the trade volume, one a tick; the reserve floor is checked before every purchase; a decline for it reads `reserve-floor`.

## The dispatch lock survives a lost connection (meta#424)

- A dropped database connection no longer ends the process or leaves this instance believing it holds the lock; a standby that takes over waits 60 s. The autopilot's own take checks it is still live and clears the ship's refusal count.

## Contracts are judged at every market (meta#462, meta#500)

- The reachable market with the highest expected profit is taken, not only the cheapest; a ship the live markets show cannot get away accepts nothing; a sale failing for a passing reason is tried three times.

## A contract ship sells its other goods first (meta#452)

- Two new phases, `CONTRACT_TRAVEL_TO_SELL` and `CONTRACT_SELL`. A hold full of other goods no longer skips purchase and delivery forever, a press takes such a ship, and nothing is bought past a contract's deadline.

## Mining is a routine (meta#448)

- The hand-written mining state machine is gone; the interpreter runs `miningRoutine`. Phases, events, game calls and stored rows are unchanged.
- No kind of work has a state machine of its own any more.

## Contract work is a routine (meta#447)

- The hand-written contract state machine is gone; the interpreter runs `contractRoutine`. Phases, events, game calls and stored rows are unchanged.
- Load now refuses a `goTo` that does not lead to the step its flight's wait picks (every kind but scout), and a contract word in another kind's routine.

## The autopilot asks for a new contract (meta#511)

- When the game holds no contract, Live asks for one with a ship already at a faction waypoint. Shadow says that it would, and `POST /autopilot/contracts/negotiate` sends it.
- `GET /autopilot/contracts` carries `nextContract`. New events `negotiation_*`, new table `contract_request`.
- With no ship at a faction waypoint, Live sends one there as a scout task (`negotiation_ship_sent`): a scout first, else an idle ship. Shadow names it and moves nothing.

## A limit for the public reads (meta#533)

- The public reads of the database wait in bounded queues, one read at a time each; one too many is a `503` with `Retry-After`. The ship list and the contracts list share the read that waits.
- The services' own hand-control reads do not wait there, and neither do the scheduler and the operator's actions.
- The database pool is larger, and a read that also asks another service asks it before Postgres.

## The operator acknowledges a problem (meta#513)

- New `POST /anomalies/acknowledge` and `/anomalies/unacknowledge` (`fleet:control`), body `{ dedupeKey }`. Digest anomalies carry `acknowledgement`.
- It holds while firings are at most 60 minutes apart. Detection, dedupe and webhook delivery are unchanged.
- New table `anomaly_acknowledgement`, pruned by retention. New events `anomaly_acknowledged` and `anomaly_acknowledgement_withdrawn`.

## The label names the route, and finished cycles are reported (meta#492)

- Every labelled call also says where the cycle takes its cargo from, where it goes and what it is.
- A finished mining run, contract delivery or scout assignment is reported to agent-service once. Task reads carry `cycleBeganAt`.

## A contract ship buys only what it can fly to (meta#490)

- Before a purchase the delivery point must be in range in the ship's own flight mode, with a full tank too. If it is not, nothing is bought and the contract goes back at once (`delivery_out_of_range`; a confirmed cycle ends `out-of-range`). Goods already aboard are kept with the contract.
- The planner offers a contract by the same rule, in every flight mode: CRUISE over refuel stops, every other mode one flight a leg (BURN twice the distance in fuel, DRIFT 1, STEALTH the distance). BURN mining and scouting reach is judged so too.
- Discovery judges the route as in CRUISE, so no flight mode declines a contract.
- BURN fuel is still priced at the CRUISE rate.

## A contract that is gone is not assigned (meta#473)

- The planner no longer assigns an accepted contract that the stored copy does not list, shows fulfilled or shows past its deadline. If the copy cannot be read, no contract is assigned in that tick; mining and scouting go on.

## Every asteroid type is mined, and the sell pick reads stored rows (meta#532)

- The planner took only `ASTEROID_FIELD`, so a system of `ASTEROID`s was never mined. It now takes all three asteroid types and counts the way on to a market that lists the ores.
- The sell pick read every market signed in, which overwrote scouted prices with price-less answers. It now reads the stored rows.
- An extraction refused twice in a row with ore aboard sends the ship to sell it, instead of retrying every tick.
- A docked market without prices is waited at, not picked again and again.

## The metrics rollup is removed (meta#476)

- The rollup loop, its retention prune and `METRICS_ROLLUP_INTERVAL_MS` are gone. `GET /metrics/context` is now always served: the recent events, with `rollups: []`. `rollupLimit` is accepted and ignored.
- The table `metrics_rollup` is neither made nor touched. A database that has it keeps it and its rows; dropping it is a separate decision.

## The operator confirms a proposal and the ship runs that one cycle (meta#484, part 3 of 3)

- New `POST /autopilot/ships/:shipSymbol/cycle` (operator only): in armed Shadow it starts one cycle of one ship, or continues or replaces an interrupted one. A refusal is a `409` with a code and writes nothing, except that a press for an interrupted contract fulfilled by hand ends its cycle.
- The press judges by the evaluation again, reads the stored copy only, and sends nothing itself. A repeated press starts one cycle.
- `proposal` of an evaluation now also answers for a ship with an interrupted task. New cycle outcome `replaced`.
- An interrupted contract's own reserved spend no longer blocks the work that would replace it, and an accepted contract is judged by what the game still owes.

## The scheduler can run one confirmed cycle in Shadow (meta#484, part 2 of 3)

- In Shadow the one ship of a confirmed cycle is driven to the end of that cycle; every other ship is only previewed. No route confirms a cycle yet.
- At most one purchase per confirmed cycle, also when its answer is lost. Nothing runs after a restart without a new confirmation. Arming Live takes a confirmed task over.
- Task reads carry `confirmedCycle`, the evaluation a `stamp`; hand-control and `pauseState` treat a running cycle as Live. New events `cycle_confirmed` and `cycle_ended`.
- Live sends what it sent before, with one database write before a purchase.

## The evaluation says what a press could confirm (meta#484, part 1 of 3)

- `GET /planner/evaluation` carries `proposal` (what the planner would assign to an idle ship now) and `offOptions` (the options of a kind switched off by a weight of 0) per ship.
- A contract the stored copy shows missing, fulfilled or past its deadline is no longer listed. One more stored read while a contract is accepted; no game call.
- A read only: nothing starts yet, and what Live assigns is unchanged.

## The autopilot's work is labelled, and `profit_drop` reads agent-service (meta#476)

The money is counted in agent-service (meta#474, meta#475), which could not tell the autopilot's actions from hand ones.

- Every sale, purchase, refuel, fulfil and accept (also the operator's press on an offer) carries `X-Work-Kind`, `X-Work-Cycle` and, on contract work, `X-Work-Contract`. An action without a label no longer compiles.
- One identity per mining run, contract trip with its delivery, or scout assignment, stored in the new column `ship_task.cycle_id` before the first action and shown as `cycleId` on the ship task reads. A skipped delivery ends the trip.
- `profit_drop` judges the autopilot's money of `GET /earnings?hours=6` instead of the metrics rollup, so what is traded by hand never fires it. The rollup itself stays for now.
- **Roll forward only.** An older image sends no labels and leaves old identities on the rows. If it was rolled back anyway, run `UPDATE ship_task SET cycle_id = NULL` with the service stopped before the new image starts.
- Needs agent-service with `/earnings` (meta#475). No new game request, route or knob.

## A ship is only given targets it can leave again (meta#456)

The planner asked whether a ship could reach a target, never whether it could leave it, and a part-full ship could be flown to its field with fuel for one way.

- A field, market or delivery point is offered only if the ship can still fly on to a market that sells FUEL (or a marketplace nobody has read). Travel plans the same exit, refuelling earlier or taking a better last stop. CRUISE with a tank only.
- A miner that cannot fly back to its field sells the ore aboard (`mining_no_way_out`). A miner with no buyer in one flight flies to one over refuel stops.
- A ship standing where no exit is in reach gets no target; `planner_no_viable_target` carries `noExitInReach: true`. A dropped field is logged with `reason: "no-way-out"`.
- A ship without an exit in reach discovers no contract either, so it accepts none; another idle ship that can get away does.
- No new SpaceTraders request, migration, route, knob or schema change. Departures now always read the stored market rows.
- Accepted risk: a ship can fly to an unread market, find no FUEL there and be stuck.

## Contracts are priced for every trip and accepting keeps the reserve floor (meta#465)

A contract was priced for one trip, and accepting never looked at `credit.reserveFloor`.

- A load larger than the hold is priced for every trip (distance, fuel cost, cycle time), and a ship's score counts its own trips. Rows accepted earlier hold a one-trip distance, so their extra trips lower their score.
- Discovery declines a contract whose cost would take the credits below the floor (`contract_evaluated` with `reason: "reserve-floor"`), after what assigned and unworked accepted contracts have still to buy. The decline is final; the offer can be accepted by hand.
- On a contract of several trips a ship refuels where the rest of the contract needs it. No new SpaceTraders request to evaluate, score or accept; no migration, route, knob or schema change.

## A dead-man switch watches the autopilot from outside (meta#48)

Anomaly detection lives inside this service, so a dead service or host paged nobody.

- New public route `GET /api/automation/heartbeat`: 503 while armed with no scheduler tick completed in 5 minutes. No new knob, env var, schema or game call; `/health` is unchanged.
- The timer, metric and alarm that use it live in the infrastructure repo.

## Planned refuel stops are flown (meta#457)

The planner counted a target behind a refuel stop as reachable, but the ship was sent straight there and the game refused.

- Travel flies the stops: navigate, dock, refuel, orbit, navigate on. A ship at a refuel point fills up first when the trip needs more than it has. Contract scoring and travel judge fuel with one function (`planTrip`). No migration, route, knob or schema change.
- A hop costs what the game charges (rounded distance, at least 1), so 100.4 now fits 100 fuel. A ship not in CRUISE flies straight, as before, and buys only what a direct flight can deliver.
- `*_navigate` names the hop in `destination`, plus `finalDestination` on a stop. New events `contract_not_at_target`, `mining_not_at_target` and `scout_not_at_target`: a step with something left to do away from its waypoint flies back, topping up first where FUEL is sold (also repairs a stored copy that missed a hop).
- A target abandoned on refusals (or our own errors) is not given to that ship again for one hour (in memory).
- Not covered: a stop can bring a ship to a place it cannot leave (meta#456).

## The sell market is picked by what the cycle then earns per hour (meta#393)

The sell leg took the best price in the system, however far.

- It now ranks buyers by (earned this cycle + sale − fuel) over (cycle hours + leg), on one direct flight with the fuel aboard. Reads `flight_observation`; no new game call, knob, route or schema.
- `mining_market_selected` carries the numbers. `mining_no_market_found` adds `outOfRange`, is logged once per spell and leaves the task unsaved, so `ship_idle` fires. A waiting ship picks again after 10 minutes, or at once when its fuel, position, cargo, flight mode or task row changes.
- A ship can now wait with cargo where it could not before: every buyer out of range, or its waypoint missing from the system's list (a counted failure).

## Scout and contract dock time is measured (meta#132)

Scout and contract scoring charged an assumed 0.1 h of non-flying time forever.

- New table `dwell_observation` (additive): one row per finished scout or contract task. No new game call, no new knob.
- The planner and `GET /planner/model` use the measured figure (`transactOverheadHours`, `provenance.transactOverhead`, `dwellSampleCount`); the knob stays the cold-start value. A game reset empties the table with the other measurements.
- Expect more scouting and short contracts against mining once it is measured; `scout.creditsPerRefresh` (500) near 135 keeps the earlier visit rate.

## Fuel used per flight is stored (meta#392)

Only a fleet-wide fuel price was calibrated; how much fuel a flight burns was not kept. Step 1 of meta#45's sell-leg route awareness.

- New table `flight_observation` (additive), one row per autopilot flight from the navigate answer and the stored ship copy. No new game call. meta#393 will read it.
- Pruned after `RETENTION_DAYS` and emptied on a game reset.

## A ship that is gone gives up its task (meta#372)

A scrapped ship left its task row behind, and a contract assigned to it was stuck.

- A live tick ends the task of every row whose ship is missing from the stored copy (`gone_ship_task_dropped`): a live contract is offered again, a fulfilled one recorded, a dead one left `assigned`. An empty ship list releases nothing, shadow writes nothing.
- No schema, route, knob or game call.

## Test and planner tidy-ups (meta#161, meta#158, meta#162)

- The replan and evaluation handlers throw without a scheduler. `createApp` lost its `policy` and `registerRoutes` options; tests swap the routes through `testSupport/routeOverrides.ts`.
- The slow `staleShipTask` test is faster. No behaviour change in production.

## Two scouts no longer fly to one market, and only a read with prices counts (meta#458, meta#460)

Two idle ships picked the same stale market, and a read that returned no prices still marked the market fresh.

- Scouts skip markets another ship's scout task targets.
- A docked read asks navigation-service for a fresh row when the stored one has no prices. Only a read with prices refreshes; a scout that gets none leaves the market alone for an hour (in memory).
- `market_stale` can now fire for a market that never shows prices.

## The measured fuel price is per distance again (meta#459)

A refuel answers in market units, and one market unit is 100 fuel. The units were read as fuel, so `fuelCreditsPerUnitDistance` came out about 100 times too high and trip costs with it: in contract scores, and in the reserve-floor check of mining and scouting. The mining score itself has no fuel term.

- `calibrate` multiplies a refuel row's units by 100. Applied on read: no row is rewritten or deleted, no schema change, no new game call, and rows from before the fix are read correctly.
- Contracts evaluated before the fix keep the frozen `expected_profit` they got with the high price.

## A refuel point is a waypoint that sells FUEL (meta#394)

Every marketplace counted as a fuel stop, so a ship tried to refuel where no FUEL is sold.

- The planner reads each marketplace's stored market row and counts it only if FUEL is in its `exchange` or `exports`. Ships refuel only there. No new game call.
- A marketplace nobody has read yet is not a refuel point.

## Survey and extract return to orbit at the field (meta#453)

A ship moved or docked by hand while the autopilot was off resumed its stored `SURVEY` or `EXTRACT` step where it was.

- Both steps now go back through the travel step when the ship is not in orbit at its field. No schema, route or knob change.

## Scout work runs as a routine (meta#425, meta#445)

The hand-written scout state machine is gone. `advanceScoutTask` is the built-in `scoutRoutine` run by one interpreter (`routine.ts`), the first of the three task kinds to move.

- **Borrowed vocabulary, not a conformant runtime:** `do`, `call`/`with`, `switch` with `when`/`then` and the flow directives of the CNCF Serverless Workflow DSL 1.x. A task type outside that subset is refused at load.
- **Nothing changes outside the service:** same game calls in the same order, same events, same stored ship task and API answers. Steps are named by the stored phases, so no column and no migration.
- A bad built-in routine stops the service at startup. A routine that passes 32 `switch` tasks without an action throws and counts as that ship's failure.
- `readMarket` includes the dock and the fuel top-up. A `switch` may not follow a `goTo` while `PHASE_AFTER_WAIT` picks the phase after a flight.
- No route, table or knob. Mining and contract work are untouched.

## A task starts from a docked or in-flight ship (meta#191)

A ship handed back by the operator may be docked at the field it is then sent to, or still flying somewhere else. Docked: `travelTo` said "arrived", so mining went on to survey and extract, which the game refuses for a docked ship; the task failed until `mine.failureRetryLimit` abandoned it, and the planner could send the ship there again. In flight elsewhere: the wait for its landing moved the travel phase on at the wrong waypoint.

- **Mining orbits first** when docked at its field (`mining_orbit`). **`travelTo` does nothing** (returns `null`) for a ship in transit to another waypoint, then navigates it once it has landed. Contract and scout travel get the second rule too; their docked-at-target start was already fine (they dock there).
- `ship_idle` does not count a flight the stored copy shows the ship in (or just out of): the anomaly tick hands each ship of its one copy read to the check, and the idle clock starts at `route.arrival`. A ship handed back mid-flight has no recorded wait, so it would otherwise page while correctly waiting to land.
- No schema, route or knob change.

## Anomaly types are a string-literal union (meta#257)

`Anomaly.type` and `AnomalyCandidate.type` are `AnomalyType`, the eight emitted types as plain literals, so `openapi.json` carries them as an `AnomalyType` enum and command-interface can check its wording table against it. No runtime change: stored rows are cast, and rows of the retired `credits_flat`/`profit_drop` types age out with the 7-day digest window.

## Metrics rollups take an advisory lock (meta#127)

Two replicas would each read the same `latestWindowEnd()` and write the same rollup window, double-counting it. `MetricsScheduler` now takes the `DispatchLock` under a second fixed key, `metrics:rollup`, at the start of each tick; a replica that cannot take it reads and writes nothing and logs one `console.warn` per standby spell (no event type).

- **The cached window start lives only while the lock is held without a break:** cleared on a skipped tick and in `stop()`, so a takeover resumes from the last persisted `window_end` and never overlaps.
- **`stop()` drains the loop, then releases the lock**, the same order as `FleetScheduler.stop()`.
- **No knob, no route or schema change.** `DispatchLock` and the dispatch loop are untouched. One more pooled connection is held for the process lifetime while the lock is held.

## The autopilot takes a ship after sustained denied (meta#137)

A ship whose own action kept failing with the game's `403` (`denied`: a stale `MINING_SHIP_SYMBOL`, a universe reset) looped every tick with only a `repeated_denied` anomaly. In live mode the fifth identical denial of a ship's own step now also takes it: same flag, task drop and skip as the operator's take (`ship_manual_control_taken`, actor `system:autopilot`, reason `repeated_denied`), and the operator hands it back with the existing route.

- **Taken in `FleetScheduler.handleTickFailure`**, after the failure's own write, so no tick can race the take (a take inside `noteFailure` would let an abandon's stale write release a contract twice). It does not depend on anomaly detection being on.
- **Shadow never takes** (it never writes `ship_task`); denials outside a ship's own step alert only. No knob, no route or schema change.
- **Known limit:** a fleet-wide denial takes every ship; each comes back by hand.

## A game reset empties the stored market and observation data (meta#352)

After a reset, `market_intel`, `mining_observation` and `travel_observation` described a universe that was gone, so prices and markets were wrong until they aged out. `UniverseResetWatcher` (`src/universeReset.ts`) polls auth-service's public `GET /auth/v1/status` (derived from `AUTH_INTROSPECTION_URL`) at start and every 60 s and, on a later `resetDate` than the stored one, deletes the three tables, stores the date (new `universe_reset` table) and appends `universe_reset_dropped`, in one transaction. Same signal and rules as navigation-service#58.

- **Zero added game requests.** One request to our own auth-service, no credential. The tables refill by the normal path.
- **First run** stores the date and drops only if a row is older than it (product's ruling, meta#352), so a restart neither repeats a drop nor misses one.
- **Not done here:** agent-service's copy (its reconcile replaces it, but nothing triggers one on a reset, and every changed row becomes a copy difference), `ship_task` and the other tables; see the ticket.

## The ship-task reads say what a ship cannot do (meta#355)

`GET /autopilot/ships` and `GET /autopilot/ships/{s}` answer a required `unable: [{kind, reason}]` per task, the rule and phrases Evaluate shows (meta#320), so the dashboard can say "Pinned to mining, cannot mine: no mining mount" on the Fleet row and the ship's pin mark.

- **Stored copy only.** The list read reads its rows, then one `GET /copy/ships` (none for an empty list, never one read per ship); the single read one `GET /copy/ships/{s}` after its row. No game call. `unableOf` and `UnableKind` moved verbatim from `evaluation.ts` to `shipCapability.ts`.
- **Fails open.** Any failed copy read, a ship missing from the copy or a malformed one gives `unable: []`; the read still answers 200 (a visitor's read must not turn 503 for this field). Fixed 2 s cap on these reads, no log line per failure.
- **The writes stay read-free.** Take, back, pin and unpin answer the new `ShipTaskChange` (the old shape, no `unable`) rather than paying a copy read on the manual and pin paths no consumer reads; the read type keeps the name `ShipTask`. The openapi diff is therefore not add-only: the four write operations changed their 200 schema.
## The autopilot drives every ship of the stored copy (meta#198)

The fleet scheduler drove one configured ship (`MINING_SHIP_SYMBOL`). Each tick now reads agent-service's stored ship list once (`getShips`, no game call) and walks every ship in it, ordered by symbol, one action per ship, each step on that list's snapshot (no per-ship `getShip`). A ship new in the copy is driven from the next tick, no restart.

- **Lifecycle per ship.** Before each ship's step the walk re-reads the lifecycle: a stop, an abort or a mode switch ends the walk; paused only resolves a recorded wait; then the row (manual skip with the live backstop drop, the pin) and, in shadow, that ship's preview.
- **`settled()` waits for one unit**: one ship's step (with the discovery pass when that ship is the taker) or a replan, so take, back and pause answer after at most one unit.
- **Isolation.** One ship's throw is that ship's: `mining_tick_error` names it and the walk goes on. Denied runs are per ship, reset only by that ship's clean step; the fleet read and the replan keep one run each. `repeated_denied_tripped` drops `configuredShipSymbol` (ai-service reads it; its side is out of scope here). `dispatch_standby` drops `shipSymbol`.
- **Shared reads per walk.** `Planner.openWalk` reads balance, knobs and calibration once per walk, `getKnownSystems` once, `getSystemWaypoints` once per system; the committed spend is still read per decision, over the copy fleet. Discovery runs once per tick for the first idle taker in walk order, before the walk's planner read.
- **Once per spell for every ship.** `planner_no_viable_target` and `planner_assignment` are logged once per (ship, pin-or-none) spell for unpinned ships too, so a pool of idle ships does not log a pair each a tick.
- **Shadow previews every ship**, with per-ship memory; each ship is previewed alone (known limit: several may preview the same contract).
- **Lock key `dispatch:fleet`**, `listIdle` ordered by symbol, `pauseStateOf(task, status, mode)` (every non-manual row is driven).
- **Contracts read.** `waiting: manual` when no ship of the copy is out of manual control, `pinned-away` when every ship out of it is pinned away; one copy ship-list read.
- `MINING_SHIP_SYMBOL` is no longer read (a value still set is ignored); the service starts without it. Known limit: which ship takes a contract when several could is greedy walk order.
## Planner guards for a many-ship fleet (meta#198)

The first part of driving every ship of the stored copy: rules the planner and contract discovery need once ships differ, each safe on today's single-ship scheduler.

- **Capability mask.** `Planner.assignTarget` masks every kind `cannotDo` refuses for the stored ship, pinned or not; a probe pinned to mining gets `none`. `evaluateShip` drops the same kinds by the same call (its `unable` parameter is gone), so Evaluate and the planner cannot drift.
- **Fuel-free ships.** A tank of capacity 0 (a probe) flies without fuel: `fuelAwareRoute` gives it the direct hop with no range limit and `fuelUsed` 0 (new field), mining and scout floors charge it no fuel, and no FSM refuels it. Contract costs stay distance-priced, like their frozen baseline.
- **Charted systems only.** The tick, the replan and the shadow preview read navigation-service's stored `/systems` once and plan no ship outside a `charted: true` system (no waypoint read, no discovery, no assignment); one `planner_system_not_charted` per spell.
- **Discovery taker.** Contract discovery (it accepts) runs only for an idle ship whose pin allows contracts, that has a cargo hold, in a charted system; else no discovery that tick or replan and offers stay unseen.
- **Reserve floor across ships.** Every floor is judged on the balance minus the not-yet-bought share of assigned contracts in any phase before fulfilment: owed (`contract.units_required - ship_task.units_delivered`) minus the contract good the ship's snapshot holds (`ContractRepo.committedSpend(fleet: ShipSnapshot[])`, `floorCredits`); a ship missing from the fleet reserves nothing, for the planner, Evaluate and the Contracts read alike. `planner_assignment` adds `committedCredits`; replay uses it. Fuel of mining and scout tasks in flight is not reserved (accepted limit).
- `Planner.assignTarget` takes a required `fleet`, `loadContext` and `loadShared` a required fleet too. No knob, endpoint or migration; `planner_assignment` gains one field (`committedCredits`), which replay reads. Replay also judges the floor on the recorded `estimatedFuelCost` (0 for a fuel-free ship), falling back to the distance for older rows.
## A contract settled by hand before the purchase buys nothing (meta#353)

A contract fulfilled, or fully hand-delivered, while the ship was travelling to the procurement market or standing at `CONTRACT_PURCHASE` still bought a hold of goods for it: meta#304 reads the stored copy on the failure path only, and a purchase that succeeds is not one. Now `dispatchPurchase` reads the stored contracts copy (`getContracts()`, no game call) once, right before `purchase`, and runs `decideHandWork` on it (which now covers `CONTRACT_PURCHASE` like `CONTRACT_DELIVER`). The FSM returns `TickResult.handWork` with the task unchanged and nothing bought; the scheduler applies it through `applyHandWork` (extracted from `reconcileHandWork`), logs `contract_reconciled`, and saves nothing of the step. An outcome that cannot be applied (the row moved on) is a counted failure, bounded like any other.

- One copy read per purchase call. Dock, refuel and travel-leg ticks read nothing. An unreadable copy, or a contract missing from it, buys as before.
- Partly delivered: the tick lowers `units_required` and buys nothing; the next tick buys the new remainder (min of what is owed and the free hold). That one-tick delay is intended: the row owns the units owed (meta#279), so the number is never bought on before it is written.
- Failure counters are not reset by this path (as in meta#304); the next successful tick resets them.
- Known limit: goods already aboard stay in the hold after a `fulfilled` or `delivered` outcome, as after a hand-take.

## The take route's description says what a repeat take does (meta#300, meta#347)

The route's description said taking a ship already manual "changes nothing and logs nothing". True only when the ship holds no task: a repeat take on a ship with a leftover task drops it and logs one `manual_task_dropped` (meta#289, pinned by `manualControl.test.ts`). The JSDoc, and so `openapi.json`, now say that. Description text only, no behaviour change.

## The tick skips the ship read while a wait runs (meta#312)

Every tick called `getShip` for a ship with a pending wait (a flight, a cooldown), although resolving a wait needs no ship read. `FleetScheduler.tick()` now returns before `getShip` while `waitingUntil` has not elapsed, armed or paused alike; a paused ship with a future wait still counts as finishing. Waiting for a timer costs no read.

- Visible change: a failing `getShip` (or a missing contract row for a contract task) now surfaces once the wait elapses, not during it (product ruling: https://github.com/V-M-Pioneer-Trading/meta/issues/312#issuecomment-7860958831).
- No knob, endpoint or migration.

## Shadow mode logs a change, not every tick (meta#305)

Armed shadow mode appended one `planner_shadow_assignment` event per 5 s tick, 720 identical rows an hour per ship, pushing older events out of the Autopilot Log's 200 newest rows. It now appends only when the decision changes. The decision key is the kind plus its target: mine by `asteroidWaypoint`, contract by `contractId`, scout by `scoutWaypoint`, none by itself. Scores, detail, pin and the none-reason changing do not re-log.

- The baseline is in memory only, and resets on arm, mode switch, pause and stop. A restart therefore logs one extra row; nothing is stored for it.
- A failed append leaves the baseline unset, so the next tick retries.
- No new game call, database read, knob, endpoint or migration.

## A contract is scored from each ship's own position (meta#321)

Contracts were scored from the route of the ship that discovered them, frozen at discovery, and that score served every ship, so a ship elsewhere got the discoverer's estimate. `Planner.contractScoreOf(record, ship, context)` now flies the ship's own route (ship, procurement market, delivery point; both legs on `fuel.capacity`, as `evaluateContract` does) over the routes already loaded: profit is the frozen profit minus the fuel price of the distance difference, and the cycle hours come from the ship's distance. `scoreContracts`, `evaluateShip` and the hand-accepted ordering all use it; `planner_assignment` records `contractTravelDistance` and `contractExpectedProfit`. No game call, no migration, no openapi change. A ship with no route to the contract skips it, with no fallback fetch. Rows recorded before `travel_distance` (0) keep the frozen score. The reserve floor is still judged on the stored row, so the planner and the Contracts read agree. Which ship takes a contract when several could stays with meta#198.

## A pin checks what the ship can do (meta#320)

`POST /autopilot/ships/:s/pin` answered 200 for any kind on any ship, so a probe could be pinned to mining and idled with no reason. It now reads the ship from agent-service's stored copy (never the game) and refuses with 409 a kind the ship cannot do (no mining laser or surveyor mount, no cargo hold for contracts); scouting is never refused, an unknown mount list passes. Evaluate gains `unable` and drops the options of those kinds. The scheduler's own assignment is not masked (left for meta#198).

## A contract settled by hand under a running task (meta#304)

A contract delivered or fulfilled by hand while its task was `assigned` was never refreshed (`refreshFromGame` skips `assigned` rows, discovery runs on idle ticks only), so the ship retried CONTRACT_DELIVER / CONTRACT_FULFILL until `consecutive_failures` paged. Now a refused deliver or fulfil reads agent-service's stored contract copy (failure path only, no game call) and ends or corrects the task: game fulfilled → row and task closed; all delivered → task goes to fulfil; partly delivered → owed units lowered. Event `contract_reconciled`, no new type, knob, endpoint or migration. Rejected: extending `refreshFromGame` to `assigned` rows (wrong place, would count the task's own units twice) and reading the copy on every contract tick.

## Signed-out visitors can look (meta#199)

`GET /planner/evaluation` and `GET /autopilot/contracts` are public (`ignoreCredentials()`): both read stores only, with this service's own machine token, so a visitor costs exactly what an operator does and the answers are unchanged (the 100-ship bound stays). Every `GET` is now public; every write still needs its scope. A body `express.json` refuses is held until the route's guard has run, so a caller with no session is a 401, not a 400 or 413; an authorized caller keeps the 400/413. `writeRefusal.test.ts` builds every POST/PUT/PATCH/DELETE from `openapi.json` and pins the 401 with no client call.

## Accept a declined contract by hand (meta#193)

The Contracts screen can list the contracts the autopilot passed over and let the operator accept one. Backend half: a read of the declined offers with the numbers behind the decision, a press that accepts one, and a planner rule that puts a hand-accepted contract to work.

- `GET /autopilot/contracts` (`fleet:control`): declined offers still open in agent-service's stored copy, and accepted contracts nobody works yet with why they wait. Stored reads only, no game call; 503 while the copy does not exist. No new storage for payment, cost or reason: cost is payment minus expected profit, the reason derives from the procurement market.
- `POST /autopilot/contracts/:c/accept` (operator): bypasses `contract.minProfitThreshold` only (`credit.reserveFloor` still gates assignment, `contract.taskWeight` 0 refuses). **One game call per press and never a repeat**: a row lock held for the press (works across replicas, costs a pooled connection for up to 35 s), a guarded update with the event only when the row changed, and a `contract_accept_attempted` event committed BEFORE the call (so a crash or restart mid-call keeps it) that stops every press until a reconcile has settled more than 135 s after the call started (35 s our wait + 30 s gateway slack + 70 s copy-walk budget, as `lastReconciledAt` is the settle time of the walks). Rejected alternatives: an in-process mutex (a standby replica), an `accepting` status (needs its own recovery), a column or timer for the block (the event log and the existing reconcile suffice).
- A press is also capped at 2 in flight per process (409 `busy`): each takes two pooled connections, the pool has no connection timeout and the dispatch lock holds one, so an unbounded burst could freeze the database use. The marker event is named `contract_accept_attempted` (it is written before every call, a successful one included; first named `..._blocked`, renamed in review).
- One additive column, `contract.operator_accepted`. `refreshFromGame` promotes a `declined` row the game shows accepted (old Accept button, crash after the call), logging `contract_reconciled`, so nothing waits on a row that lags the game.
- Planner: a hand-accepted contract is viable whatever its score and wins over mining and scouting (a pin still wins); Evaluate lists it first at 0%. The reserve-floor arithmetic is now one function (`contractBreachesReserveFloor`) used by the planner and the read. `getContracts`, `getAgent` and `getCopyStatus` map the copy's 503 to `CopyNotFilledError`; `acceptContract` takes an optional timeout.
- Known limits: the floor is checked at assignment only (as for every accepted contract); the heal runs only when discovery runs.

## Pin a ship to a kind of work (meta#192)

An operator can pin a ship to mining, contract or scout work. A hard pin, not a weight: the planner assigns the pinned kind or nothing, and never another. It lasts until released and survives a restart, because it is a nullable `ship_task.pinned_kind` column written only by the pin routes (`save()`, `recordFailure()` and `idleTask` leave it alone, as with `manual`).

- `POST /autopilot/ships/:s/pin` (`{ kind }`) and `POST /autopilot/ships/:s/unpin`: operator only, no upstream call, event `ship_pinned` / `ship_unpinned` in the same transaction as the write, none when nothing changed. `"trade"` is refused: nothing assigns it. Both ship reads and both answers carry `pinnedKind`. No DELETE verb (the CORS allow-list has none).
- Nothing is preempted: a running task finishes, and the pin applies to the next assignment. The assignment write is the guard: all three kinds now save in one transaction that locks the ship's row first and re-checks the manual flag and the pin, so a pin committed while the planner was deciding discards the decision (`planner_discarded_pin_changed`) and one committed after the lock lets that one assignment stand.
- Contract discovery is skipped for a ship pinned away from contracts, so a contract is never accepted for work the operator ruled out.
- A pinned ship with nothing viable stays idle and logs `planner_no_viable_target` once per (ship, pin), not two events every five seconds. `ship_idle` does not page for it. The shadow preview honours the pin.
- `GET /planner/evaluation?ships=A,B,C` (Evaluate): per named ship, one option per kind of work with something worthwhile, best first, with the gap to the best, plus what the ship is doing now, all from the planner's own scoring (`Planner.evaluateShip` shares `scoreKinds` with `assignTarget`, and `contractScoreOf` / `scoutCandidate` with the current-target score). It calls no SpaceTraders endpoint: ships from agent-service's `/copy/ships`, the balance from `/copy/agent`, systems from navigation-service's `/systems`, and a system's waypoints only when that list says it is charted (a ship elsewhere answers `system-not-charted`). One read each per request, pinned by call-count tests. `fleet:control` from any kind, so the one `GET` that is not public; at most 100 distinct ships. Two new `GameClients` methods, `getShips` and `getKnownSystems`.
- Decision: a hard pin over a weight (a weight is a knob nobody could tune per ship), stored over in-memory (a restart must not release it); the planner's `mine` and the stored `mining` meet in `taskKindOf` only.

## Reads from the stored copy, the reconcile clock, copy differences as anomalies (meta#297)

agent-service keeps a stored copy of the agent, ships and contracts; `getShip`, `getAgent` and `getContracts` now read `/copy/ships/:s`, `/copy/agent`, `/copy/contracts`, so no read of ours reaches the game (a 503 while no copy exists reads as `unavailable`). `CopyReconciler` (`copyReconcile.ts`, own `IntervalLoop`, independent of arm/pause/mode) checks `GET /copy` every 60 s (a fixed constant, also the retry spacing of a failed reconcile) and sends at most one `POST /copy/reconcile` when the copy was never reconciled or agent-service started after its last reconcile (the start), or when the new alert knob `reconcile.intervalMinutes` (default 5, whole minutes, 0 switches the timer off) has elapsed since agent-service's own `lastReconciledAt`; a restart or a button press therefore never double-fires. A 404 from `/copy` (agent-service without the routes) is read as absent: a log line at most hourly, no event. A failed reconcile records one `copy_reconcile_error` event per spell. `CopyDifferenceSource` pulls `GET /copy/differences?after=<cursor>` in the anomaly tick: one `copy_difference` anomaly per row (dedupe key `copy_difference:<kind>:<subject>:<sorted fields joined with ,>`, detail `{kind, subject, fields, differenceId, detectedAt}`), the cursor in the one-row table `copy_difference_cursor`, advanced past every pulled row once the tick recorded or deduped it, initialised on the first boot to agent-service's `latestDifferenceId` (no flood) and reset when that falls below it. Known limits: while this service is down nothing reconciles on agent-service's start; a repeat of the same field set on one entity inside the dedupe cooldown is suppressed (its values are still taken by the copy). The send is decided by this process clock only: one period after its last successful send whatever agent-service's timestamps say (a newer remote `lastReconciledAt` can only push it later, an unreadable one is unknown), at most one start reconcile per agent-service `startedAt`, and a failed send is retried after 1, 2, 4, 8 and then every 15 minutes (a success resets it). `POST /copy/reconcile` has its own 120 s deadline; the reconcile clock starts only from the server main (`copyReconcile: true`). No `openapi.json` change.

## Pause lets ships finish the step and reads it per ship (meta#197)

Pause already let a wait finish and started nothing new (`tick()`: paused and idle returns, paused with no wait returns, a pending wait is still advanced and its result persisted). What was missing is now added, with no new game or service call:

- Every answer that returns a ship task (`GET /autopilot/ships`, `GET /autopilot/ships/:s`, take, back) carries `pauseState`: `"finishing"` (a wait is recorded and the tick will still resolve it), `"waiting"` (nothing will be started or resolved until Resume; shadow mode always reads this), or `null` (not paused, a manual ship, a row of a ship this scheduler does not dispatch). Derived on read by `pauseStateOf` from the stored row, the lifecycle status and mode and the scheduler ship symbol; no column, event or knob. The OpenAPI field is optional, so generated consumer types do not break, but it is always sent. The schema keeps its name `ShipTask`: the controller declares an interface of that name extending the domain row.
- `hasPendingWait` (next to `isIdle`) is the one predicate for both the tick under Pause and the read, so they cannot drift (a drift-guard test pins it).
- `POST /autopilot/pause` answers only after the tick in flight has finished (`scheduler.settled()`, outside the lifecycle queue, abort unchanged). A tick that read the ship before Pause saves its result after its game call returns; until then the row still said "waiting" while a flight or sale was under way.
- Contract discovery checks `isArmedLive` before every `acceptContract`: a Pause (or abort, or shadow) landing during its awaits stops the accepts; contracts not reached stay unseen and are evaluated after Resume.
- Known limits: the state is per process (with two replicas a standby one would read `finishing` without advancing anything); a ship in transit with no recorded wait reads `waiting` (the tick resumes it on Resume); a game call already sent when Pause lands still lands. Resume continues the same task row, never a fresh assignment.

## Units owed on accepted contracts follow the game (meta#279)

Contract discovery already reads every contract on each idle tick; it now also refreshes the units owed on known `accepted` rows from the game's `unitsFulfilled` (`ContractRepo.refreshFromGame`, called before discovery's early return), so a contract the operator delivered by hand is reassigned owing the game's remaining units, and one fulfilled by hand is marked `fulfilled` instead of pinning a ship at `CONTRACT_FULFILL`. The write is monotonic (`units_required > remaining`, never raised, no row written when nothing changed) and never touches `assigned` rows. Assignment now claims the row with a guarded update (`ContractRepo.claim`) and builds the task from the returned row, so a row refreshed or taken in between is not resurrected. The abandon path releases with the delivered units (`release(id, unitsDelivered)`), in one transaction with the task save. No new request, knob, event, schema or `openapi.json` change. Known limit: a hand delivery between the discovery read and the claim still over-delivers (meta#297).

## Take drops the task inside the call (meta#289)

Take now drops the task the ship holds in every mode (live, shadow, paused, disarmed), so both task reads show the ship idle and `manual` as soon as take answers; before, the old task fields stayed on the reads until the next live tick, and for good in shadow, paused or disarmed. The drop is the existing `dropManualTask` in a second transaction after the flag transaction and after `scheduler.settled()`: a tick in flight saves unchecked, so any earlier drop would be undone. Every take drops, a repeat included; the drop is idempotent, so the contract is released and `manual_task_dropped` logged once, and the tick's own drop stays as a backstop. Take (like back) now also releases the contract of a leftover row for a ship this service does not dispatch. A crash between the two transactions leaves the task until a repeated take, back, or the first live tick; a thrown drop fails the take with a 500. No upstream call, no knob, response shape and `openapi.json` unchanged. Known limit: with two replicas `settled()` waits only for this process's tick (back has the same limit).

## Per-ship manual control: the flag, take/back, the hand-control read (meta#191)

`ship_task.manual` (additive boot migration, default `false`) marks a ship the operator flies by hand. It is written only by
`POST /autopilot/ships/:s/manual` (take) and `POST /autopilot/ships/:s/autopilot` (back), each writing the flag and its event in one
transaction; `save()` and `recordFailure()` never list the column, so no tick can clear it. Both need `fleet:control` and, on top,
`kind: "operator"`, because this service's own machine token holds `fleet:control` too. Take upserts a row for any ship, since live
mode locks every ship to hand actions. Back stamps `updated_at`, which `ship_idle` measures from. The event names
(`ship_manual_control_taken` / `_returned`) avoid the `mining_`/`contract_`/`scout_` prefixes, which the task-progress predicate in
`fleetEvents.ts` counts. `GET /autopilot/ships/:s/hand-control` is the one copy of the rule (`handControl.ts`) fleet-service and
agent-service refuse an operator's hand action by, two services that would otherwise each restate it. Both ship reads now carry `manual`.

The scheduler skips a manual ship before anything else in the tick (no `getShip`, planner, shadow log, replan or dispatch); `listIdle`
and the leftover-row warning leave manual rows out; `assignTarget` re-reads the flag after the planner's await
(`planner_discarded_manual_ship`). In live mode the first tick after a take drops the task the ship still holds (`dropManualTask`,
`manual_task_dropped`), and back does the same before it clears the flag, so a task left from a take while no live tick ran is never
resumed. The drop is one transaction on the row `FOR UPDATE`, so the tick and a racing back drop once. A claimed contract goes back to
`accepted` with `units_required` reduced by what the task delivered (the row stores what is still owed, and the next task counts from 0);
one owing nothing starts its next task at `CONTRACT_FULFILL`. Deliveries the operator makes by hand are not seen (a `shortcut:` in
`contractTask.ts`). Take answers only once `FleetScheduler.settled()` resolves, so the tick in flight when the flag lands finishes its
one action and nothing more is dispatched. Back waits for it too, before its drop, so that tick's result is what gets dropped and the
contract is released once, by what was really delivered. `ship_idle` and `consecutive_failures` skip a manual ship; earnings and `error_rate` are
unchanged.

## All ships' tasks in one read (meta#217)

`GET /autopilot/ships` answers `{ tasks }`: every `ship_task` row, ordered by ship symbol (heap order moves with each tick's UPDATE, and an
unordered answer would hand a poller a new array every time), so the dashboard reads the fleet once per poll instead of once per ship.
Public like the single read and registered only with a fleet scheduler. The rows are the union of what the single read serves, so a
ship with no row is absent from the list where the single read answers 404; no row is ever filtered, and an empty fleet is `{ "tasks": [] }`.
A new path only: the single read, and every existing answer, are unchanged.

## Retention for the event log and rollups (meta#42)

`event_log` and `metrics_rollup` grew forever (a v1 simplification from meta#14). A new background loop, `RetentionScheduler`,
keeps both to a fixed 30 days (`RETENTION_DAYS`, a constant rather than a knob, so nothing can shorten the audit trail at runtime; a
test holds it behind every reader's window). Each tick (`RETENTION_INTERVAL_MS`, default 60 s) deletes at most 5,000 rows per table
from before the horizon: 30 days ago, or the oldest row of the newest page (1,000 events, 200 rollups: the controllers' list limits
now come from the same constants) if that is older. Per type, the newest balance snapshot and lifecycle event before the horizon also
survive, so no reader's answer changes. The time predicates are index conditions on the existing indexes, which a test checks with
`EXPLAIN`. Each table's prune fails on its own: logged, retried next tick, the other table still pruned; shutdown stops it with the
other loops. The two observation tables, `anomaly` and `contract` still grow; no response, status or spec changed.

## Error answers on their own status codes (meta#168, meta#161)

Seven success responses of `openapi.json` (list knobs, pause, abort, ship task, arm, set knob at 200; append event at 201) were declared as the
answer *or* `ErrorBody`, which a generated client must narrow on every call. They now declare the success schema only, and each 4xx stays
on its own status code with `ErrorBody`. A controller answers a 4xx by throwing `HttpError` (`controllers/support.ts`), which `onError` renders as
`{ error: { message } }`; this also replaces the `setStatus`/return pairs and the planner's private `fail` (meta#161's shared-helper bullet). Tests pin every
4xx by status and exact body (`errorAnswers.test.ts`) and fail if a 2xx response references `ErrorBody` (`openapi.test.ts`). No response, status or error
body changed.

## The spec reaches meta (meta#154)

A `sync-openapi` job at the end of `container.yml` calls meta's `openapi-sync.yml` after the tests on a push or dispatch on `main`, with the
same inputs as auth-service (`spec-path: openapi.json`, the two org secrets). It does not wait for the deploy. meta accepts
`openapi/automation-service.json`; no behaviour of the service changed.

## Every route is a tsoa controller (meta#153)

`POST /events`, the planner routes, `GET /metrics/context` and `GET /anomalies/digest` move into controllers; no inline route remains and
`routePolicy` lists all of them. `openapi.json` covers every route and each operation carries a real `security` requirement on a
`clerk` http-bearer scheme (derived from `x-auth` by `scripts/write-openapi.cjs`; scopes on a bearer scheme are an OpenAPI 3.0
deviation, stated in the scheme's description). operationIds are unique. No response, status or error body changed.

## tsoa controllers begin with health and the autopilot (meta#152)

Both health routes and the six autopilot routes are tsoa controllers behind a per-route policy table (`routePolicy`,
`declaring()` in `auth.ts`); every other route is still inline and unchanged. `openapi.json` is generated and checked
in CI. No response, status or error body changed. Spec `x-auth` carries each route's requirement (auth-service's spec
has prose only); `openapi-sync` is not called yet.

## Anomalies page Telegram, not Discord or Slack (#47)

The owner chose Telegram. `ANOMALY_WEBHOOK_FORMAT` is now `generic|telegram`;
`discord` and `slack` are gone and refuse to start. `generic` is unchanged
byte for byte.

- `telegram` calls the Bot API's `sendMessage`: `ANOMALY_WEBHOOK_URL` is
  `https://api.telegram.org/bot<token>/sendMessage` and the body is
  `{chat_id, text, disable_web_page_preview: true}`, where `text` is the same
  safe one-line summary as before. No `parse_mode`: plain text, so nothing a
  field could hold is read as Markdown or HTML. The summary keeps its
  2000-character cap (Telegram allows 4096).
- `ANOMALY_TELEGRAM_CHAT_ID` (a numeric id, optionally negative, or
  `@channelusername`) is required with `telegram` and refused without it. With
  `telegram`, a URL that is not a Bot API `sendMessage` URL refuses to start.
- A delivery is a 2xx **and** `"ok": true`. Telegram's rate limit is
  `error_code` 429 with `parameters.retry_after`, honoured like
  `Retry-After` (which is still read as a fallback): capped at 5 s, abortable,
  and it ends the tick's sending.
- The URL holds the bot token, so it is never logged. Failed attempts now log
  one line each (they logged nothing before, for any format): anomaly id,
  attempt, HTTP status and Telegram `error_code`, or the fetch error's class
  name and code. Never `String(err)` or an error message: undici quotes the
  whole URL in some of them ("Failed to parse URL from ..."). Never Telegram's
  `description` either.

## Anomalies can page a Discord or Slack channel (#47, since replaced by Telegram)

Production set no webhook, so anomalies reached only Postgres and the digest.
Setting the URL alone would not have helped: Discord and Slack reject the
generic `{id, type, dedupeKey, detectedAt, detail}` body with 400.

`ANOMALY_WEBHOOK_FORMAT=generic|discord|slack` (default `generic`, unchanged)
selects the body. The chat formats send one line per anomaly, built from fields
chosen per type and validated as short tokens or numbers. They never send the
raw `detail`: before #45 it carried upstream error text, and a field added
later could again. Discord also gets `allowed_mentions: {parse: []}`. An
unknown format refuses to start. The owner still picks the target and creates
the hook.

Delivery changed in three ways:
- A `429` honours `Retry-After`, capped at 5 s, and ends the tick's sending:
  the rest of the batch waits for the next tick.
- `stop()` aborts a delivery round: the POST is cancelled, a backoff or
  Retry-After sleep wakes, and the round is not counted. Two capped waits
  alone would otherwise outlast the 8 s shutdown deadline.
- Redelivery only considers anomalies from the last hour (longer if
  `ANOMALY_INTERVAL_MS` needs it to fit every round). Without a webhook
  nothing is ever counted as an attempt, so the first webhook would otherwise
  have paged the whole stored history, oldest first, ahead of the fresh
  `autopilot_resumed_in_shadow` from the restart that picked it up.

## Failure events no longer carry upstream URLs or bodies (#45)

`mining_tick_error` (fleet and anomaly loops), `contract_discovery_error` and
`observation_write_error` stored `String(err)` as `detail.message`: the
internal host of the service called (`http://localhost:80/api/agent/...`), the
upstream's whole response body, or a database connection string.
`GET /autopilot/events` serves them to anyone. They now carry `detail.request`,
and the full error goes to the container log once, at the event that records it.

`request` contains no error text at all. An upstream failure is
`METHOD /path: STATUS`, plus `(code N)` when the body is SpaceTraders'
envelope with a numeric code, or `METHOD /path: no response (ECONNREFUSED)`.
`UpstreamCallError.requestLine` builds it at the call. Any other error is its
identifier-shaped `code` or class name (`ECONNREFUSED`, `23505`, `TypeError`),
else `Error`. The first version kept the #40 webhook's 200-character prefix and
stripped `http(s)://` origins. Review found two problems with that. First,
bare IPs, `localhost:80`, `//host`, `ws://`, connection strings,
percent-encoded and JSON-escaped URLs, and prose like "st-gateway did not
answer" all got through. Second, the prefix could split an emoji, and Postgres
then refused the event insert, so the failure count was never saved. Building
the text from known parts fixes both. The `repeated_denied` webhook changed the
same way. The helper is now `describeFailure` in `failureDetail.ts`.

Rows already written are scrubbed too. Nothing expires `event_log`, and the
public route serves the newest rows, so production's old rows would have stayed
public. There were ~437k of them in a 372 MB table, on a t4g.small with 3 GB of
disk free and 90 s to answer health after `docker run`.

That rules out one UPDATE in `migrate()`: it would block startup, write the
whole table's new tuples and WAL in one transaction, and hold its locks
throughout. Instead, `LegacyErrorTextScrubber` (legacyScrub.ts) starts after
the server is listening:
- It walks `event_log` by primary key, 2000 rows per statement with 1 s
  between batches, up to the newest id at start.
- In the three error types it removes `message`. In `repeated_denied_tripped`
  events and `repeated_denied` anomalies it removes any `request` that is not
  the new shape (`PUBLIC_REQUEST_PATTERN`). #43's version was a 200-character
  text prefix, and none of those match.
- It records progress in a new `maintenance_progress` table, so a restart
  resumes and a finished walk is never repeated.
- It logs at start and end, retries on error, and stops at once on shutdown.

Until it finishes, `EventLog` and `AnomalyRepo` drop the same fields when they
map rows, so the public routes are clean from the first request.

## A restart no longer disarms the autopilot; it resumes in shadow (Q29)

Every deploy used to disarm the autopilot, because status and mode lived only
in memory (auth-service#28 found it during the meta#103 cutover). That was a
consequence of autopilot-design decision 4 — the pasted game token could not
outlive the process — and decision 4 is superseded (auth-design.md): there is
no token here any more, so nothing forced the disarm except the code.

The owner chose option C. The lifecycle is now one row, `autopilot_state`,
written on every arm, pause and abort in the same transaction as its event.
A boot restores it, **except live**: armed or paused live comes back armed or
paused in shadow, logs the restore with actor `system:restart`, and raises one
`autopilot_resumed_in_shadow` anomaly asking the owner to re-arm live. A
deploy is not the owner saying "keep trading", so the restart keeps everything
that costs nothing and stops short of dispatch. Shadow comes back as shadow
with no anomaly: nothing was lost, and an anomaly is the one way this service
asks a human for something. The downgrade is written back, so a crash loop
pages once.

All lifecycle changes now run on one queue behind the restore. An arm persists
before it takes effect; a pause or abort takes effect before it persists. That
closes the known limitation where a failed event write left status and audit
trail diverged in the unsafe direction.

The same change adds graceful shutdown on SIGTERM/SIGINT: refuse lifecycle
changes (503) and let accepted ones persist, stop the three schedulers after
their in-flight ticks, close the HTTP server, close the pool, exit 0 — or 1 on
a failed step or after 8 s. Before, Node ran as PID 1 in the container with
no handler, so `docker stop`'s SIGTERM was ignored and the process was
SIGKILLed mid-tick after the timeout. Production is Docker on EC2, so this
covers `docker stop` and a host reboot only; the deploy script's
`docker rm -f` is SIGKILL and needs a `docker stop -t 9` before it (infra PR). `makeFlakyPool` moved from `contract.test.ts` to `testSupport/`.

## Stale ship_task rows, repeated denied (#40)

A replan now considers only the configured ship. A leftover `ship_task` row for
another ship (a universe reset) is ignored with a log line, never deleted, and
no longer fails every replan. `mining_tick_error` carries the ship actually
requested. Five identical `denied` failures in a row from one source (replan or
tick) raise one `repeated_denied` anomaly through the anomaly checker (dedupe
cooldown, immediate delivery, stop guards). A clean outcome of the same source,
or a pause, abort or re-arm, re-arms it. Webhook detail carries only the request
path, status and a short message prefix. Abort and re-arm (stop/start) clear the
runs; the tick and replan sources can each page once for one incident.

## Shared ESLint config (meta#105)

`@v-m-pioneer-trading/eslint-config` 1.0.0 (strict, type-checked typescript-eslint)
is a devDependency, `eslint.config.mjs` only calls `base({ tsconfigRootDir })`,
and `npm run lint` runs in the existing CI test job. Every violation was fixed
in code; there is no baseline. Each `eslint-disable` carries its reason after
` -- `. Typing changes only, no behaviour change: `pool.query` calls name their
row type, `res.body` in tests is cast to the shape the test reads, and the
test-only `app.locals` hooks are reached through `testSupport/appHooks.ts`.

## clerk-client 2.0.1: what separates scopes, and key case (meta fixture v6)

The shared auth package moved from 2.0.0 to 2.0.1 (clerk-client#11,
meta#107). The API is unchanged, but two behaviours change, and both now match
the Go and Java clients:

- A session's `scope` is split on runs of space, tab, CR and LF only.
  Before, it was split on every Unicode space, so a scope joined to the next
  one by a no-break space also granted that next scope.
- A center answer with two top-level keys equal ignoring case, or with a
  contract key in another case, is a 503. Before, keys were compared exactly.

## Shared auth package renamed to clerk-client (2.0.0)

The dependency moved from `@v-m-pioneer-trading/introspection-client` 1.2.0 to
`@v-m-pioneer-trading/clerk-client` 2.0.0. Rename only; the API is the same.
Entries below keep the old name, as it was then.

## A relayed upstream 403 is `denied`, not `credentials`

In production the mining loop logged `mining_tick_error` with
`failureKind=credentials` for `GET .../ships/RADOMSKY-TEST-1: 403 Agent does
not own or cannot access ship RADOMSKY-TEST-1.` — SpaceTraders' own answer,
relayed unchanged by agent-service, because the ship symbol was stale after a
universe reset. `classifyUpstreamStatus` mapped every 401 and 403 to
`credentials`, so the verdict sent an operator to auth-service for a
configuration problem.

A 403 is now `credentials` only when it carries the family's scope sentence
(`this action requires a scope this session does not carry`, pinned by the
introspection client, and the family's only 403); any other 403, including
one that happens to carry a family 401 sentence, is the game's and reads as
the new kind `denied`. A 401 stays `credentials` whatever the body: the game's own 401
(token `reset_date` mismatch) is the gateway's credential, and still
auth-service's to fix. The sibling's scope `403` stays `credentials` on
purpose: our machine token is genuine but under-scoped, a grant only
auth-service can change. A machine-token failure keeps decision 22's
mapping (`unknown-caller` is `credentials`, anything else `unavailable`)
and never reaches a status. The introspection 503 stays `unavailable`. `denied`
on a dispatch spends the unrelated budget like the other two plumbing
verdicts, since re-planning onto another target cannot fix the ship.

For the stale-symbol case itself **only the label changes**. A stale symbol
fails `getShip`, the first call of every tick, before the FSM runs; that
failure reaches the loop's error handler, not `handleTickFailure`, so no
budget is spent either way. The loop keeps ticking and logging
`mining_tick_error`, now with `failureKind=denied`, until an operator fixes
the symbol. Alerting on, or self-pausing after, a sustained `denied` from
`getShip` is a follow-up and not part of this change.

The production message is pinned in `upstreamFailure.test.ts`, at the
classifier and end to end through a real `getShip` against a stub
agent-service; `gameClientsAuth.test.ts` drives all three refusals through
the real fetch path.

## Two new scopes on three routes (meta#59 step 4, decision 22)

`POST /events` now requires `events:write`; `POST /planner/replan` and
`PUT /planner/knobs/:name` require `planner:advise`. One literal per route
(decision 20): `fleet:control` satisfies none of the three, and arm, pause and
abort keep it. The `policy`-only knob fence on `kind` is unchanged. ai-service's
token carries `events:write planner:advise` and no `fleet:control`.

Deploy: before this ships, ADD `events:write planner:advise` to the operator's
existing Clerk `public_metadata` scopes (`fleet:control agent:reset
universe:refresh`); do not replace them.

## auth-service mints the machine token (meta#59 step 2, decision 22)

This service no longer mints its own Clerk M2M token. `m2mToken.ts` is gone;
`resolveM2MTokenSource` returns the package's `createCentralM2MTokenSource`
(`@v-m-pioneer-trading/introspection-client` 1.2.0), configured by
`AUTH_M2M_TOKEN_URL` and `AUTH_M2M_CALLER_SECRET`, both required.
`CLERK_M2M_SECRET_KEY` and `DEV_M2M_SIGNING_KEY_FILE` are no longer read and
are logged as ignored when set, because the rollout keeps the old variable in
production until step 3. The token is fetched once before listening: a `401`
from the center exits 1, anything else logs and starts anyway.

## auth-service verifies every token (meta#80 step 8, decision 21)

This service no longer verifies a Clerk token. Each guarded request's bearer
goes to auth-service's introspection endpoint through
`@v-m-pioneer-trading/introspection-client` (pinned at 1.1.2), and the route compares the answer, `{sub, kind, scopes}`,
with what it declared. There is no local fallback: a second verification path
is what decision 10 forbids.

What each route declares:

- Every `GET`, health on both paths included: `ignoreCredentials()`. The
  header is never read and the center never called, so dashboards and health
  keep working while auth-service is down.
- `POST /autopilot/arm|pause|abort`, `POST /planner/replan`,
  `PUT /planner/knobs/:name` and `POST /events`: `fleet:control`, from any
  kind of caller (as of this step; replan, knobs and events moved to their
  own scopes in the entry above, decision 22 step 4).

The app and its API router are `secured()`, so an undeclared route refuses to
start. Unmatched paths now get a JSON `404` rather than Express's HTML page.
A malformed JSON body is now `400 malformed JSON body` and an oversized one
`413 request body too large`, where both used to be a `500` carrying the
parser's own message. The knob-class refusal reads "is an alert knob".
401, 403 and 503 sentences are the package's; the 403 no longer names the
scope.

Behaviour changes a caller will notice:

- **`X-Service-Secret` is gone**, with `AI_SERVICE_SECRET`. `POST /events`
  used to take it instead of a Clerk session, and `PUT /planner/knobs/:name`
  picked its requirement from whether the header was present. The package has
  no shared-secret primitive by design: a machine presents a Clerk M2M token
  like every other caller. ai-service moves to one when it deploys (meta#59);
  until then it cannot write here. meta#80 records ai-service as not yet
  deployed, so no running caller loses access.
- **The knob fence keys on `kind`.** Only `kind: "operator"` may write every
  class; anything else, which today means `machine`, may write `policy` only
  and gets the same `KnobClassForbiddenError` `403` as before.
- **`actor` is the caller's `sub`.** `knob_changed.actor` used to be the
  literal `"ai-service"` for any holder of the shared secret, which named a
  role, not a credential; it is now the `mch_…` or `user_…` the center
  reported. `POST /events` stamps `detail.actor` the same way and overwrites
  whatever the caller put there.
- **Fail-closed.** With auth-service down, every mutation is a `503` (one
  attempt, 1 s timeout, no retry). Reads are unaffected.

Configuration: `CLERK_JWT_KEY`, `CLERK_JWT_KEY_FILE` and `CLERK_ISSUER` are
no longer read; `AUTH_INTROSPECTION_URL` (the full endpoint URL) and
`AUTH_INTROSPECTION_SECRET` are required and refuse startup when missing.
`jose` is gone from the dependencies. The *outbound* M2M token
(`CLERK_M2M_SECRET_KEY` / `DEV_M2M_SIGNING_KEY_FILE`) was unchanged then; decision 22 replaces it (above).

The failure classifier already mapped every other service's introspection
`503` ("the authentication service could not process this request") to
`unavailable`, since it is a 5xx without the credential sentence; a test now
pins it, so an auth-service outage can never spend a target's retry budget.

Tests stopped signing tokens. `authTokens.ts` hands out opaque strings a stub
center recognises, answered in-process for the suites and over real HTTP in
`introspectionWiring.test.ts`, which drives every route class against a stub
center. 1.1.2 is the release that makes two `Authorization` lines no
credential (fixture v4): 1.1.1 verified the first line, so a caller chose which
of two credentials was checked by choosing their order. The wiring suite sends
real separate lines over a raw socket and pins `401 a bearer token is required`
with no center call on a write, and `200` with no call on a public read.

## Each task kind writes its own opening shape too

The entry below stopped the scheduler *interpreting* per-kind column meanings,
and named `assignTarget` as the mirror half it was leaving. That half: the
scheduler wrote the opening task inline per kind — `tradeSymbol`,
`marketWaypoint`, `destinationWaypoint` and the starting phase — so the module
deciding that `tradeSymbol` is the deliverable for a contract and the extracted
good for mining was the scheduler, while the modules reading it were the FSMs.

Each kind exports a `start*Task` now, built on `idleTask`, and `assignTarget`
calls one of the three. The scheduler keeps the transaction a contract
assignment is written inside (meta#30) — the task and the contract's `assigned`
status have to land together — which is *when* to write, not *what*.

`assignTarget`'s switch also gained an exhaustiveness guard. Unlike `advance`
and `cargoAtStake` it returns `void`, so TypeScript was content to let a missing
arm fall straight through: a new task kind would have been planned, matched
nothing, saved nothing, and left the ship idle to be replanned every tick with
no event and no error. The contributor checklist had started claiming the
compiler catches this, which it did not.

What remains of meta#75 B7 is the row itself: three kinds sharing one 18-field
shape, which needs a migration and a change to the `/autopilot/ships/:s`
response.

## Each task kind says what it means by the shared columns

Three task kinds share one `ship_task` row, and they mean different things by
the same columns: `tradeSymbol` is the extracted good for mining and the
deliverable for a contract, set at different moments; `asteroidWaypoint` is
wherever the planner sent the ship, including a scout's market.

That is not what this change fixes — the row is still flat, and splitting it is
migration-shaped. What it fixes is where the *scheduler* had to know the
difference in order to decide something: whether abandoning a target would
strand cargo, worked out by enumerating contract phase names inline. A scheduler
reading FSM internals to make a decision the FSMs are the authority on.

`assignTarget` is the mirror half and is deliberately left: it writes
`tradeSymbol`, `marketWaypoint` and the opening phase per kind inline, so the
scheduler is still the *author* of the meanings the FSMs now interpret. Fixing
that means the FSM modules construct their own opening task, which is a bigger
change and closer to the row split the issue actually asks for.

Each FSM module exports its own predicate now — `miningCargoAtStake`,
`contractCargoAtStake`, `scoutCargoAtStake` — and the scheduler switches over
the three, the same shape as `advance`. Adding a task kind fails to compile
until it answers.

The scout case turns out to have been wrong rather than merely implicit. The old
conditional applied mining's rule (`tradeSymbol !== null`) to every non-contract
task, which gave the right answer for a scout only because nothing sets that
column on one. A scout row that somehow carried a `tradeSymbol` would have been
retried on the same target forever, on the strength of cargo a scout cannot
hold. It says `false` now, and a test pins it.

The three contract phases were untested individually — dropping any one of them
from the list left the suite green, while stranding whatever had been bought.
Each is pinned now, along with the phase before the purchase, where giving up is
the correct answer.

## One knob snapshot per anomaly tick

The planner has had this rule since it existed: `DecisionContext` is one fetch
of everything a decision depends on, so every arm of it scores against the same
numbers. The invariant stopped at the planner's edge. An anomaly tick made
**nine** separate `knobs.get()` round trips — eight inside the checks, all of
them concurrent, and a ninth for the dedupe window after they returned.

No single threshold was ever read twice, so the hazard is not one alarm
disagreeing with itself. It is two *different* knobs coming from either side of
an operator's edits, and the ninth read is the plainest case: a cooldown change
landing while the checks ran meant a tick that judged the fleet under one policy
and suppressed the result under another.

`AnomalyScheduler.tick` now reads `getValues()` once and passes it down.
`AnomalyChecker` takes a `KnobValues`, not a `KnobRepo` — with the `Pool` that
went in the previous change, it now holds the judgement and none of the
retrieval at all.

Pinned by counting reads rather than by racing a write, because the failure it
prevents is a race: the test asserts exactly one `getValues()` and no `get()`
per tick, and that `runChecks` actually received a complete snapshot. Its
fixture arms the autopilot with a ship and seeds enough rollups that every check
reaches its threshold read — without that, three of the eight are unreachable
and a check reading its own knob passes unnoticed.

The anomaly loop also has an error callback now. The fleet loop has always had
one; this loop did not, so a throwing tick was swallowed by `IntervalLoop`'s
default and detection stopped dead with nothing in the log. A tick that now
depends on the whole knob table is one more way to throw.

## The event log answers questions instead of handing out its table

`fleetEvents.ts` already owned which types mean task progress, a failed action
and credits arriving. `AnomalyChecker` was still issuing six queries of its own
against `event_log` and two against `metrics_rollup` — reaching past the modules
that own those tables, and restating the vocabulary on the way through.

`EventLog` now answers the questions the checks actually ask: what the balance
read at an instant, when the fleet first started recording it, what the operator
last said they wanted, what was earned in a window, how much of what the fleet
did in a window failed, which markets it is pricing against. `MetricsRepo` and
`replay.ts` still read the table directly, and both are aggregating rather than
asking; `AnomalyChecker` now issues no SQL at all. `MetricsRepo`
answers the one the profit-drop check asks — the latest rollup against its own
trailing average, which is one method because the two numbers only mean
anything together. `AnomalyChecker` has **no `Pool`**: it contains the judgement
and none of the retrieval. `fleetEvents.ts` gained the three vocabulary items
that were still written out as literals (`LIFECYCLE_EVENT_TYPES`,
`CREDITS_SNAPSHOT_TYPE`, `MARKET_SELECTION_TYPE`).

## The decision record is one type, and replay applies the planner's own rule

A planner decision is logged in one of two layouts — flat when mining or
nothing won, nested under `miningDetail` when a contract or scout did, because a
flat `chosen` there would name an asteroid field the ship was never sent to.
Both were declared independently in `planner.ts` and `replay.ts`, with a note in
`CLAUDE.md` asking future readers not to add a third. `plannerDecision.ts` owns
the type, both layouts, and the writer/reader pair; the layouts stay, because
normalising them would strand the archive replay exists to read.

The drift that was already there: replay spelled out the reserve-floor half of
the planner's assignability rule and not the `score > 0` half. So a replay of
`mine.taskWeight=0` — the knob's documented off switch — reported a chosen
field for every decision the planner had logged as `planner_no_viable_target`.
Both now call `isViableCandidate`, and replay calls `breachesReserveFloor`
rather than re-deriving it. Replay is what the knob-tuning workflow rests on;
a confident wrong answer there is worse than no answer.

## Upstream failures are classified, and the retry limit means what it says

`mine.failureRetryLimit` answers one question — "is this target not working
out?" — but every failure used to count toward it. `UpstreamCallError` carried
a status code whose only reader was an error handler no route could reach, so
an expired M2M token, st-gateway holding no SpaceTraders credential, a
fleet-service outage and the game refusing an action in this ship state were
all the same event to the scheduler: three or four ticks each, then every task
in the fleet abandoned and re-planned onto targets that were never the problem.
That is the failure mode auth-design.md decision 19 describes, and it is worst
exactly when it is least recoverable, because a re-plan needs the same upstream
that is down.

`gameClients.ts` now classifies each failure once, at the call, into an
`UpstreamFailureKind`: `unavailable`, `credentials`, `malformed` or `rejected`;
`scheduler.ts` adds `internal` for "our own code threw". Every failure still
counts — their sum is what lets the `consecutive_failures` alarm name a stuck
ship whatever is stucking it — but on *two* counters, against two budgets.
`rejected`, `malformed` and `internal` spend `mine.failureRetryLimit`,
unchanged. `unavailable` and `credentials` spend a hundred times that on
`ship_task.unrelated_failure_count`, a new column. Cargo in the hold still
outranks all five.

Two counters and not one, because one number cannot be spent against two
budgets: five ticks of an outage would leave the next genuine refusal one
strike from abandoning a target it had never once failed against — and a
recovery is precisely when refusals arrive, since the game state moved on while
the ship sat there. That is the same fleet-wide storm, one tick later.

300 ticks is at least 25 minutes and can be hours: a dropped timer fire during
an in-flight tick and the 15s call timeout both stretch it, and the retry-limit
knob goes to 20. All of them outlast a deploy, a restart or a credential
refresh, which is the whole requirement.

A failed tick also stopped stamping `ship_task.updated_at`, via a new
`recordFailure`. `ship_idle` measures from that column, so writing it on every
failure hid the longest stuck state this service can enter behind the one check
whose job is to notice it. That masking lasted three ticks before; with the new
budget it would have lasted the whole outage.

Not "retry forever", because an upstream can be permanently broken in a way
that looks transient — navigation-service serves a deterministic 500 for a
corrupt cached market until an operator clears it, and a scout has no cargo at
stake to justify sitting on it for the rest of the run.

Not a *shorter* fuse for `malformed` either, tempting as it is for a request
that will fail identically forever: fleet-service and agent-service answer
`404` for any unrouted path, so a rolling deploy produces one, and it is
indistinguishable from a permanently wrong request at every layer. Zero retries
there would abandon the whole fleet on a single bad tick — the same failure
reached another way.

Two boundaries use documented upstream behaviour on top of the status, both as
bonus precision rather than as the rule. `400` means the game said no unless
the body carries `error.fields`, which only fleet-service emits (agent-service
answers plain text, navigation-service RFC 9457). `503` means a missing
credential only when the message says so — the sole difference between
st-gateway's two 503s, and a signal that does not survive navigation-service,
which collapses every upstream 5xx into its own `502`. Both gaps cost a
`failureKind` label, never safety.

Two existing tests simulated a bad target with a `500`, which the taxonomy
exposed as testing something else: they proved "reassignment happens" from an
outage that now correctly doesn't cause one. Both use a `400` game refusal now.

## The test suite stops racing a wall clock

Both loops now expose a way to force exactly one tick, and tests use it instead
of running a 15ms interval and polling to see what happened. `IntervalLoop`
already had `runOnce()`; the anomaly loop already exposed it as
`forceAnomalyTick`. The fleet loop — mining, contracts, scouting, replan,
shadow mode — did not, which is why its flakes kept coming back while the
anomaly loop's were fixed properly.

Every flake this suite has had came from that gap: `669b101` (poll and tick
periods aliasing, so a phase lasting one tick was invisible and `contract.test`
passed about 30% of the time), `649d266` (`credits_flat` racing a `FakeClock`
jump), and a recurrence on 2026-09-06 where two `taskFsm` assertions failed only
in full runs and passed in isolation — indistinguishable from a real breakage
without re-running.

Also fixed here: `runOnce()` was a silent no-op on a stopped loop, so a test
that stopped the schedulers and then forced a tick passed without ticking. It
throws now. That is the exact failure the method exists to prevent.

Two sleeps turned out to be hiding vacuous assertions — "no dispatch while
paused" and "no re-dispatch on resume" both slept and then asserted that nothing
had happened, on a loop that no longer ticked at all. They force ticks now, so
they assert what they claim to.

Ten sleeps turned out to be hiding vacuous assertions of that kind, found by
auditing every sleep that sat inside a *passing* test rather than only fixing
the ones that failed. Each now forces ticks; the metrics resume assertion, for
instance, fails under a mutation of the resume guard where before it could not.

`FakeClock` had ten copies (nine identical, one missing `advance`) and
`GameClients` had one good in-test fake; both are now single shared adapters
under `testSupport/`. `MetricsScheduler` gained the `forceTick` the other two
loops had. Suite time went from ~56s to ~35s, and three consecutive runs are
clean.

## Anomaly detection no longer needs somewhere to page

Detection was gated on `ANOMALY_WEBHOOK_URL`: no URL meant no `AnomalyScheduler`,
so no checks ran and `GET /anomalies/digest` was never registered. That coupled
*noticing* a problem to *having somewhere to send it*.

Production had been in exactly that state. ai-service is not deployed, so the
variable was never set, so the entire subsystem was off — no checks, no digest,
and no context source for the AI supervisor. It was invisible because a missing
route reaches the browser as the dashboard HTML (CloudFront maps origin 404s to
`index.html`), so it looked like a working page rather than a 404.

Detection and delivery are now independent. With no URL configured the checks
run, anomalies are recorded, and the digest serves them; only the page is
skipped. An operator reading the digest is a perfectly good audience on its own.

A missing webhook is deliberately **not** counted as a failed delivery. Doing so
would spend the anomaly's `MAX_DELIVERY_ROUNDS` budget against a webhook nobody
asked, so anything recorded before a URL was configured would already be past
its ceiling and would never be sent once one appeared.

## The digest was dropping what it existed to show

Five event types were written to the log and then filtered out of
`/anomalies/digest` — the surface an operator reviews hourly and the AI
supervisor reads for context. The record existed; the page never showed it.

`contract_discovery_error` is the one with a scar: decision 19's outage took
the entire autonomous loop down, and it was found by grepping the raw event log
for exactly this type, because the digest filtered it. `observation_write_error`
is the subtler one — calibration stops recording, and the planner goes on
scoring against the last values it measured, confident and drifting.

Also added: `dispatch_standby` (another replica holds the lock, logged once per
spell), `knob_changed`, and `knob_clamped` — the last of which the audit had
introduced specifically so a deploy silently pulling a tuned value back inside
new bounds would stop being invisible, which left that fix half-finished.

The inclusion rule is now written down: not "is this an error", but "would
someone be wrong about the fleet without it, and does nothing else say it?"
The digest is bounded and read by a human, so routine per-tick chatter staying
out is half the point, and there is now a test for each half.

## Two alarms that read the event log in mining's terms

Both were the same root cause: the event vocabulary was written out separately
in `anomaly.ts` and `metrics.ts`, so each consumer decided for itself what
counted. `fleetEvents.ts` now owns those answers.

- **The error-rate alarm fired at 100% on a healthy contract fleet.** Its
  denominator counted `mining_%` events; its numerator counted
  `mining_tick_error` and `mining_task_failed`, which the scheduler logs for
  *every* task kind. A window containing only contract work therefore scored
  one failure against a denominator of one: rate 1.0, threshold 0.1. That the
  name is historical was already documented two lines below the table
  describing the split — nobody had connected the two. `mine.taskWeight = 0`
  is supported, so this needed nothing exotic to reach.
- **The no-earnings alarm ignored contract income.** It proved earnings with
  `mining_sell` alone. Contracts pay an advance on accept and the balance on
  fulfil, and neither is a sell, so a fleet earning well on contracts paged
  `earnings_stalled` every dedupe window forever. This is the check added
  precisely because it cannot switch itself off, so the only escape was
  widening an `alert` knob — the move the class fence exists to prevent.
  Neither payment was recorded at all, so the fix logs `payment` on
  `contract_accepted` and `contract_fulfilled` and counts both.

The rollup carried the same two skews, which is why the metrics an operator
checked agreed with the false alarm. `credits_per_hour` now includes contract
payments, so `profit_drop` stops being blind to them too.

## The rest of the audit

The remaining findings from the architecture review, after the two alarms
below. Same theme throughout: mechanisms built correctly, then not wired to
the thing they protect.

- **The knob-class fence was a read filter.** The supervisor was *shown* only
  policy knobs and trusted not to name any other; nothing rejected a write, so
  it could have resolved "the error alarm fired" by making the error alarm
  unable to fire. The write path now checks class inside the same row lock as
  the write. An operator with `fleet:control` may write any class; a machine
  caller may write `policy` only, and gets `403` otherwise.
- **Ship dispatch had no cross-process lock.** The re-entrancy guard was an
  in-memory boolean covering one process overlapping itself, so two replicas
  would each drive the same ship and each dispatch its own purchase, against a
  reserve-floor check that had accounted for one. Dispatch now takes a
  Postgres advisory lock; a second instance logs `dispatch_standby` and waits.
  Session-level, so a process that dies releases it rather than wedging the
  fleet.
- **A single cycle set a field's revenue estimate outright.** Recency decay
  cannot prevent that — an average over one sample is that sample — so one
  lucky trip could send the fleet to a distant field, where the only cycles
  able to correct the error were the ones the error caused. Estimates are now
  shrunk toward the fleet average by two pseudo-observations.
- **The observation cap erased rarely-mined fields.** Capped fleet-wide, a
  quiet field's own cycles fell out of the window on a busy fleet, so it
  reverted to the (higher) fleet average and became attractive again — the
  fleet re-learned the same disappointment on a loop. The cap is now per field.
- **Mining's overhead was billed to scouting and contracts.** It is calibrated
  as the residual of mining cycles, so it includes survey, extraction and
  cooldown that a market visit never performs; charging it inflated a
  ten-minute pricing trip toward half an hour and biased every comparison
  toward mining. Both now use `cycle.transactOverheadHoursPrior`.
- **Contract scores were frozen under a model that had moved.** Cycle time is
  re-derived from the stored route under the current calibration, so a
  contract evaluated on a cold fleet is no longer compared against mining
  scores that have since doubled. Expected profit stays frozen, since it
  depends on prices the decision has not re-read.
- **A failed anomaly delivery was never retried.** The record was safely in
  Postgres, which is what made the loss invisible; dedupe then ensured no
  later firing would replace the missed page. Later ticks now retry the oldest
  undelivered anomalies, up to a bounded total, then give up.
- **Redeploys clamped tuned values silently.** Every API-driven change writes
  an event; a boot that moved an operator's value wrote nothing, so the audit
  trail and the running configuration disagreed with nothing marking where.
  `syncKnobDefinitions` now reports what it changed and the entrypoint logs
  `knob_clamped`.
- **Replan re-ran contract discovery once per idle ship.** What is on offer
  belongs to the agent, not to whichever ship is idle, so N idle ships paid
  for N identical passes inside one tick while the tick guard held everything
  else. Discovery now runs once per tick.

## Two alarms that switched themselves off

Both from an architecture review of the autopilot's safety machinery.

- **A dead fleet stopped alarming after about six hours.** `ship_idle` and the
  credit snapshots both require armed-and-live, so a fleet left *paused* was
  watched by nothing at all; and `profit_drop` compares the fleet only against
  its own trailing average, so once that average decayed to zero there was
  nothing left to fall below. Every check went quiet exactly when an outage
  stopped being transient. `earnings_stalled` gains a third reason,
  `no_earnings`: nothing sold at all across `anomaly.noEarningsMinutes` while
  the autopilot is armed or paused. It measures against zero rather than
  against history, and treats paused as "meant to be working", so neither
  escape hatch applies to it.
- **The cash floor shipped switched off.** `credit.reserveFloor` defaulted to
  `0`, where the check reduces to "would this take the balance negative" and
  reserves nothing — so the guard against the unrecoverable
  out-of-fuel-money spiral was nominally on and functionally absent on every
  fresh deployment. It now defaults to 5000, roughly ten round trips' fuel at
  the prior rate. `0` still disables it, but now as a deliberate write.
  Existing deployments keep whatever value they hold: a stored `0` is
  indistinguishable from one an operator chose, so it is not overwritten.

## Structure pass: shared FSM, one interval loop, one freshness store

A refactor of how the pieces fit, with the bugs it turned up fixed along the
way. No new knobs; the API is unchanged.

- **Re-arming after an abort never ticked again.** `stop()` set a flag that
  `start()` never cleared, so the documented recovery path (abort, re-arm)
  silently left the ship idle until the process restarted. Every scheduler now
  runs on one `IntervalLoop` (`intervalLoop.ts`) that owns the one-tick-at-a-
  time guard, the draining stop, and a restartable start — the same ~40 lines
  three classes used to carry separately.
- **`ship_idle` paged on every long flight.** It measured time since the task
  row last changed, and a row doesn't change during a 30-minute transit. Time
  inside a wait the ship was told to sit through no longer counts.
- **`mine.taskWeight = 0` demoted mining instead of disabling it.** A zero
  score still beat "nothing else on offer". Anything scoring at or below zero
  is now not a candidate, which also keeps a contract that can only lose money
  from being flown.
- **Contract and scout tasks never refuelled.** Only the mining sell leg did,
  so a ship handed back after a delivery to a non-market waypoint could be too
  dry to reach anything, and idle there forever on `planner_no_viable_target`.
  Every task now tops up at every marketplace it docks at.
- **Two ideas of "market freshness" that disagreed.** The planner scouted
  against `market_intel` (written only by scouts); `market_stale` read the sell
  leg's from-afar cache comparisons, which don't refresh anything. A miner
  that had just sold at a market could be sent straight back to scout it. One
  store now: `market_intel` is written whenever a docked ship reads a market,
  and both the planner and the alert read it.
- **Fuel cost is measured from the purchase itself** — units bought against
  credits paid — instead of dividing the price by the distance flown that
  cycle, which assumed the cycle began on a full tank.
- **Contract purchases counted unrelated cargo as contract goods**, buying too
  little and believing too much was owed. Only the contract's own good counts.
- **Contract evaluation loaded the world once per contract** (waypoints,
  credits, calibration, every market). Discovery now loads one context and
  reads each market once, and evaluation is pure arithmetic over it.
- **Knob names are typed.** `KNOB_DEFINITIONS` is the source of `KnobName`;
  a misspelled knob is a compile error rather than a `NaN` score.
- **Malformed numeric env vars** (`SCHEDULER_INTERVAL_MS=5s`) refuse to start
  instead of becoming a `NaN` interval that fires every millisecond.
- The three task FSMs share `taskFsm.ts` (travel, dock, refuel, wait
  resolution) and derive their targets from the task instead of being handed
  them; `contractScheduler.ts` is `contractDiscovery.ts`, since it was never a
  scheduler; `MiningScheduler` is `FleetScheduler`; `createApp` takes an
  options object; `withTransaction` and `syncKnobDefinitions` moved out of
  `db.ts` so knobs and db no longer import each other.

## Measured value model, knob classes, replay

Replaced the planner's hand-typed constants with values measured from the
fleet's own flight history, and split knobs into `model` / `policy` / `alert`.

- **The planner was a distance sort.** Mining revenue was one flat knob
  (`mine.expectedCreditsPerCycle`, 5000) shared by every asteroid field, and so
  were ship speed, cycle overhead and fuel cost. With every term but distance
  constant across candidates, `(revenue × weight) / (2d/speed + overhead)` is
  strictly decreasing in `d` — the scoring machinery could only ever pick the
  nearest reachable field. Revenue is now measured per field from completed
  cycles (`mining_observation`), speed and fuel from real flights and refuels
  (`travel_observation`), and overhead as the residual that travel doesn't
  explain. The old constants survive as `*Prior` knobs used only until there's
  data.
- **Mining and contracts weren't comparable.** Contracts scored on real payment
  and real market prices; mining scored on the 5000 constant. The single knob
  nobody could calibrate decided every mining-vs-contract trade-off.
- **Knobs gained classes.** `model` values describe the universe and are now
  calibrated, `policy` values are preferences, `alert` values are the
  thresholds that decide when something is wrong. The AI supervisor's tool
  surface is restricted to `policy`, which closes a real hole: previously it
  could resolve an `error_rate` anomaly by setting
  `anomaly.errorRateThreshold` to its in-bounds maximum of `1`, permanently
  silencing the check instead of addressing what tripped it.
- **Degenerate knobs collapsed.** `scout.taskWeight` and
  `scout.valuePerRefresh` only ever appeared as a product; they are now the
  single `scout.creditsPerRefresh`. `mine.taskWeight` and
  `mine.creditsPerCyclePrior` stopped being degenerate on their own, since
  per-field revenue now varies between candidates while the weight doesn't.
- **Scouting was priced instead of disabled.** `scout.valuePerRefresh`
  defaulted to `0`, so ~150 lines of FSM, three knobs and a table never ran in
  the default configuration. `scout.creditsPerRefresh` now defaults to `500`.
- **`profit_drop` and `credits_flat` merged into `earnings_stalled`.** Two
  checks measuring one thing, which meant two pages for one problem. Both
  conditions remain separately tunable and are reported in `detail.reasons`.
- **Added `npm run replay`.** The docs had claimed decisions were replayable
  since the planner landed; the log's shape supported it but no tool existed.
  Scoring moved into pure functions (`src/scoring.ts`) so past decisions can be
  re-scored under different knobs with no network access.
- **Added `GET /planner/model`**, showing the calibrated values and whether each
  was measured or assumed.
- **Fixed multi-leg fuel range.** `fuelAwareRoute` applied the ship's *current*
  fuel to every leg, understating range after a refuelling stop. It now takes
  initial fuel and tank capacity separately.
- **Fixed the duplicate waypoint fetch.** `getSystemWaypoints` was called twice
  per assignment; a decision now loads its context once.
- **Test isolation.** Files truncated different subsets of tables and only some
  reset knobs, so outcomes could depend on file order. All now share
  `resetDatabase`.

## Shadow mode ([meta#21](https://github.com/V-M-Pioneer-Trading/meta/issues/21))

Arming with `mode: "shadow"` runs the full scoring cycle and logs every
would-be decision without writing task state or dispatching any ship action.
Switching modes requires an explicit re-arm.

## AI supervisor integration ([meta#19](https://github.com/V-M-Pioneer-Trading/meta/issues/19))

`POST /events` for an external supervisor to append its own rationale, with
`type` restricted to the `ai_` namespace so it can log decisions but never
spoof a lifecycle or planner event.

## Anomaly detection ([meta#15](https://github.com/V-M-Pioneer-Trading/meta/issues/15))

Six deterministic health checks on a fixed interval, every threshold a bounded
knob. Anomalies persist before webhook delivery is attempted, with retries and
dedupe. (Now five — see the merge above.)

## Metrics rollups ([meta#14](https://github.com/V-M-Pioneer-Trading/meta/issues/14))

One rollup per tick covering the window since the last, resuming from the last
persisted `window_end` after a restart. Plus `GET /metrics/context`, bounded to
fit an AI context window.

## Fleet replan ([meta#13](https://github.com/V-M-Pioneer-Trading/meta/issues/13))

Re-scores every idle ship when a knob changes, an anomaly fires, an operator
asks, or a periodic fallback comes due — all sharing one debounce clock.
Running work is never preempted.

## Market scouting ([meta#12](https://github.com/V-M-Pioneer-Trading/meta/issues/12))

Refreshing a market's prices became a first-class task competing in the same
credits/hour units, with `market_intel` tracking freshness and value growing
linearly with staleness.

## Contract loop ([meta#11](https://github.com/V-M-Pioneer-Trading/meta/issues/11))

A second FSM sharing the mining FSM's travel helpers and its
one-action-per-tick discipline. Contract discovery and evaluation run inline
before every assignment decision — an earlier draft ran them in a background
scheduler, which raced the planner and let a freshly discovered, higher-scoring
contract lose to mining purely for being mid-evaluation.

## Planner ([meta#10](https://github.com/V-M-Pioneer-Trading/meta/issues/10))

Replaced the configured asteroid field with scoring across every field in the
system, plus the knob table and fuel-aware routing. The original design called
for BFS; it shipped as Dijkstra because legs have real distances.

## Mining loop ([meta#9](https://github.com/V-M-Pioneer-Trading/meta/issues/9))

The tracer bullet: one configured ship, one configured field, travel → survey →
extract → travel → sell → refuel, persisted per phase so a restart resumes.
Later extended for multi-good cargo
([meta#36](https://github.com/V-M-Pioneer-Trading/meta/issues/36)) — a survey
can yield several goods, so `SELL` re-shops for a market that buys whatever the
current one won't.

## Autopilot lifecycle ([meta#8](https://github.com/V-M-Pioneer-Trading/meta/issues/8))

Arm / pause / abort, the in-memory token, and the append-only event log.

Also: transactional contract assignment
([meta#30](https://github.com/V-M-Pioneer-Trading/meta/issues/30)), the
cargo-at-stake rule for contract failures
([meta#27](https://github.com/V-M-Pioneer-Trading/meta/issues/27)), the knob
editor UI ([meta#18](https://github.com/V-M-Pioneer-Trading/meta/issues/18)),
and the MCP server's read surface
([meta#20](https://github.com/V-M-Pioneer-Trading/meta/issues/20)).
