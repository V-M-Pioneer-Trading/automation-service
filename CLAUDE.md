# automation-service — implementation notes

Working notes for contributors and coding agents. The [README](README.md) says
*what* the service does and why; this file says how the code is put together,
which invariants it depends on, and what will bite you. Keep it current: when
you change an invariant, change it here in the same PR.

## Commands

```bash
docker run --rm -d --name automation-service-test-db -p 5433:5432 -e POSTGRES_PASSWORD=test -e POSTGRES_DB=automation_test postgres:16-alpine
npm test                      # full suite; needs the Postgres above (jest.env.js defaults DATABASE_URL to it)
npx jest src/__tests__/x.test.ts
npm run typecheck             # tsc --noEmit; run before every commit, strict mode is on
npm run lint                  # shared ESLint config (meta#105), --max-warnings 0; CI runs it before the tests
npm run openapi               # regenerates openapi.json from the controllers; CI fails when the committed file is stale
npm run replay -- --set mine.taskWeight=2 --since 6h --verbose
```

CI (`.github/workflows/container.yml`) runs `npm run lint`, the openapi.json freshness check and `npm test` on PRs and on pushes against a fresh
Postgres 16. The image is built, pushed and redeployed only on a push to `main`, and
only after that test job passes. The `sync-openapi` job also runs only after the tests, on a push or dispatch on `main`, and proposes `openapi.json` to meta's `openapi/` (meta#154). Deploy permissions (`packages`, `id-token`) are
declared on the `docker` job, never at workflow level. A PR-only `image` job builds the same image (arm64, no push, no credentials), because
the tsoa routes are generated at build time and a Dockerfile that misses an input would otherwise fail only after the merge deploys.

## Module map

| File | Owns | Depends on |
|---|---|---|
| `server.ts` | `createApp(options)`: wiring, the `app.locals` entries the controllers read, which conditional routes are omitted, `app.locals` test hooks | everything below, clerk-client |
| `controllers/*.controller.ts` | The tsoa controllers (health, autopilot, events, planner, observability): every route of the service. Collaborators come from `app.locals` (`controllers/support.ts`) | lifecycle, repos |
| `auth.ts` | Scope constants, `routePolicy` (what each tsoa route requires) and `declaring()`, the registrar that puts that declaration first on every tsoa route | clerk-client |
| `scheduler.ts` | `FleetScheduler`: the tick (fleet read → replan → walk every ship of the copy: assign or advance one task step → persist) | planner, discovery, the `<kind>Task` files, repos, shipCapability (the discovery taker rule, meta#198), dispatchLock, gameClients |
| `planner.ts` | `Planner`: one `DecisionContext` per decision, scores mining/contract/scout, pure `evaluateContract`, pure `evaluateShip`; `openWalk` (one shared read per fleet walk, meta#198) | scoring, routeCost, observations, repos, shipCapability (the capability mask, meta#198), gameClients (types), lookup |
| `shipCapability.ts` | `cannotDo(ship, kind)` (meta#320): the reason a stored ship cannot do a kind of work, or null. Pure, fixed constants; unknown mounts are capable. `unableOf(ship)` / `UnableKind`: every kind it refuses, with the reason, for Evaluate and the two task reads (meta#355) | gameClients types |
| `evaluation.ts` | `evaluateShips`: the Evaluate read (meta#192), a store-only read for the named ships. Reads `getShips` (agent-service copy), `getAgent`, `getKnownSystems` once each and `getSystemWaypoints` once per charted system, then scores with the planner. Writes nothing | planner, clients, repos, shipCapability |
| `contractDecisions.ts` | The operator's side of contracts (meta#193): `listContractDecisions` (the Contracts read: Postgres joined with agent-service's stored copy, no game call) and `acceptByHand` (the press: one transaction around row lock, copy read and at most one `acceptContract`) | contractRepo, eventLog, failureDetail, gameClients, knobs, scoring, transaction, clock, autopilotState and shipTaskRepo (types) |
| `tradeNote.ts` | The note of a trade (meta#606): the only writer of `ship_task.trade_note`, the money and contracts it holds back, the two rules that settle it, `isSurelyRefused` | gameClients, reconcileSettle |
| `constructionTask.ts`, `constructionRoutine.ts`, `constructionActions.ts`, `constructionWork.ts` | A ship's work on a site (meta#589): `releaseReason` between steps, the words `buyMaterial` and `supplySite`, and their `ConstructionGuard` (stored site, the ships at work, the units each has taken). Nothing starts it yet | construction, tradeNote, contractRepo |
| `tradeGate.ts` | `notedTrades`: the `purchase` and `sell` the routines' words are handed, which write the note first. `StoodDown` | tradeNote, gameClients |
| `tradeTask.ts`, `tradeRoutine.ts`, `tradeActions.ts` | Trading (meta#483): `startTradeTask` (the order), the routine, the words `buyTradeBatch` and `sellTradeBatch`, `bookUnclearTrade`. Nothing starts it yet | contractActions, taskFsm, tradeNote; routine (types only) |
| `tradeCandidate.ts` | What one `ShipSnapshot` would get out of one market-service opportunity, or why none (meta#483). Pure; `Planner.bestTrade` ranks with it for the Shadow log | tradeBatch, scoring, taskFsm |
| `reconcileSettle.ts` | The settle time of a reconcile, for the accept press and the trade notes | gameClients |
| `scoring.ts` | The credits-per-hour arithmetic. Pure, no imports from the rest of `src` | nothing |
| `routeCost.ts` | `fuelAwareRoute`: Dijkstra over waypoints with fuel constraints (a hop costs the rounded distance, at least 1), and the one fuel-free rule (tank capacity 0: no range limit, `fuelUsed` 0, meta#198). `planTrip`: a route through several targets, its next hop and the fuel needed to the next refuel point; the planner and travel both judge with it (meta#457). Pure | gameClients (types) |
| `miningSites.ts` | Which waypoints are mined and the way from each to a market that lists its ores (meta#532), from waypoints and stored rows; worked out once per system in `Planner.loadSystem` | refuelPoints, gameClients |
| `refuelPoints.ts` | Where a ship can refuel (meta#394): the market sells FUEL. `storedRefuelPoints` reads a system's stored markets in one call to market-service (meta#480), no game call | gameClients |
| `contractDiscovery.ts` | See/evaluate/accept contracts, called inline by the scheduler before each assignment | planner, contractRepo, scoring |
| `nextContract.ts` | Asking for a contract when the game holds none (meta#511): the one rule over stored data for tick, decisions read and press, the `contract_request` row, the send. See "Asking for a contract" | confirmedCycles, contractRepo, contractDecisions (`isAcceptBlocked`), eventLog, gameClients, knobs, planner (`nearestScout`), refuelPoints, shipCapability, shipTaskRepo, workLabel |
| `goneContract.ts` | `goneContract(game, now)` / `deliverableRows`: the one rule for a contract the stored copy no longer lists, shows fulfilled or past its deadline (meta#372, meta#465, meta#473). Pure | contractRepo, gameClients |
| `contractHandWork.ts` | `decideHandWork(task, row, game)`: pure, DB-free; from the stored contract copy, what a refused deliver/fulfil (meta#304) or a purchase about to be made (meta#353) means: settled, all delivered, partly delivered, or null. The scheduler's `applyHandWork` applies it (`reconcileHandWork` for the failure path) | types from contractRepo, gameClients, shipTaskRepo |
| `taskFsm.ts` | Shared task pieces: `TickResult`, `TaskContext`, travel (with its refuel stops, meta#457)/dock/refuel/wait resolution | gameClients, shipTaskRepo, routeCost, refuelPoints |
| `routine.ts` | The routine interpreter (meta#425): `loadRoutine(kind, document)` validates a routine and returns that kind's advance function; the format types, the closed lists of actions, places and conditions, the travel and market actions, the spin guard, the `goTo` rule. Never imports a `<kind>Task` file (import cycle) | taskFsm, shipTaskRepo, miningActions, contractActions |
| `miningActions.ts` | The mining words of the interpreter (meta#448): `survey`, `extract`, `sellHold`, the places `assignedField` (orbit where docked, no way out) and `bestMarket` (the pick of a buyer). `GATHERING`: the phases of the two kinds that gather and sell (meta#515), which `sellHold` and both places take by the routine's kind | taskFsm, gameClients, routeCost, refuelPoints, miningSites, scoring; routine (types only) |
| `siphonActions.ts`, `siphonTask.ts` | Siphoning gas (meta#515): the word `siphon` (mining's `extract` without a survey), `advanceSiphonTask`, `startSiphonTask`. Nothing starts it yet | miningActions, siphonRoutine, routine |
| `contractActions.ts` | The contract words of the interpreter (meta#447): `buyOwed`, `deliver`, `fulfil`, the places `contractMarket` and `contractDestination` (with their onward targets), `allDelivered`, and the selling before the purchase (meta#452): `contractBuyer`, `sellOthers`, `noOtherGoods` | taskFsm, contractHandWork, miningActions, gameClients, scoring; routine (types only) |
| `builtInRoutines.ts` (scout), `miningRoutine.ts`, `siphonRoutine.ts`, `contractRoutine.ts` | The built-in routines, data only, one file per kind so a test replaces one without the others | routine (types only) |
| `miningTask.ts`, `contractTask.ts`, `scoutTask.ts` | Per kind: `start*Task` (how one begins), `advance*Task(ctx)` (one action per call), `*CargoAtStake(task)` (what it means by the shared columns). All three answer for the kind; none of them lives in the scheduler. Every advance function is that kind's routine, loaded by the interpreter | routine and its routine file, shipTaskRepo |
| `observations.ts` | `ObservationRepo` + `calibrate()`: measured model with priors as fallback | knobs (types only) |
| `dwellTracker.ts` | `DwellTracker`: ship -> start of the scout or contract task being timed (meta#132), in memory | nothing |
| `knobs.ts` | `KNOB_DEFINITIONS` (source of `KnobName`), `KnobRepo`, `syncKnobDefinitions` | transaction |
| `db.ts` | `createPool`, `migrate` (idempotent DDL only — it runs before listen and must stay fast whatever the table sizes) | knobs (for the sync) |
| `legacyScrub.ts` | `LegacyErrorTextScrubber`: the #45 background walk that removes pre-#45 error text from old rows, in small batches after listen; progress in `maintenance_progress` | fleetEvents |
| `transaction.ts` | `withTransaction(pool, fn)` | pg |
| `intervalLoop.ts` | `IntervalLoop`: the one guarded timer every scheduler runs on | nothing |
| `dispatchLock.ts` | `DispatchLock`: Postgres advisory lock making "one process drives the fleet" true across processes. One key, `dispatch:fleet` (the scheduler) | pg, crypto |
| `fleetEvents.ts` | The event vocabulary: task progress, failed actions, credits arriving. SQL predicates only, no I/O | nothing |
| `anomaly.ts` | `AnomalyRepo` (owns the `anomaly` table), and `AnomalyChecker` — eight read-only checks that take **no `Pool` and no `KnobRepo`**: they judge, they don't retrieve | knobs (types only), marketIntel, eventLog, failureDetail. The earnings come through a function (`readEarnings`, meta#476) |
| `anomalyAcknowledgement.ts` | `AnomalyAcknowledgements` (owns `anomaly_acknowledgement`, meta#513): one row per `dedupeKey`, tied to a firing; `stillGoingOn` is the one rule for "same problem" and "listed". Read by the digest and pruned by retention, never by detection or delivery | pg |
| `anomalyScheduler.ts` | Runs checks (fleet-wide `runFleetChecks` once; `runShipChecks` for each non-manual ship of the stored copy, one `getShips` read per tick, skipped for that tick when the read fails, meta#198), dedupes, persists, delivers, requests replans | anomaly, webhookDelivery |
| `webhookDelivery.ts` | `WebhookDelivery` (POST with retry/backoff) and the body formats (`generic`, `telegram`). `telegram` is a Bot API `sendMessage` body, plain text (never add `parse_mode`); delivered means 2xx **and** `"ok": true`, and `error_code` 429's `retry_after` counts as a `Retry-After`. **The URL holds the bot token: never log it, `String(err)` or an error's message** (undici quotes the URL in some); failed attempts log only through `describeFetchFailure` and the status/`error_code`. The chat format builds one line from fields chosen per type in `SUMMARIES`; **never the raw `detail`** (free text; before #45, upstream error text). `repeated_denied`'s `request` stays out too, as defense in depth. `deliver(anomaly, signal)` takes the anomaly scheduler's stop signal, so a shutdown never waits out a backoff or a 429 `Retry-After`; a 429 ends the tick's sending. A new anomaly type that should say more than its name adds an entry there, with only short-token or numeric fields | anomaly (types only) |
| `universeReset.ts` | `UniverseResetWatcher` (meta#352): polls auth-service's public status for `resetDate` (once at start, then every `RESET_CHECK_INTERVAL_MS` = 60 s, fixed), and on a later date than the persisted one (`universe_reset` row) deletes `market_intel`, `mining_observation`, `travel_observation`, `flight_observation`, `dwell_observation`, stores the date and appends `universe_reset_dropped` in one transaction. No game client, no replan, no reconcile | eventLog, intervalLoop, transaction |
| `constructionPlan.ts`, `constructionSurvey.ts` | Who works on a site and with what (meta#589): `planConstruction`, pure, and `surveyConstruction`, which gathers its input from stored data. Evaluation, press (through the evaluation) and the construction read ask it; Live (`FleetScheduler.sitePick`) too, never a rule of its own; `beginConstruction` (`constructionAssign.ts`) is the one write for press and Live; the number's lock (`lockNumber`) is taken before any ship row. A contract the planner picks for a ship goes before that ship's site (`siteGoesBefore`, asked by evaluation and Live). navigation-service ends a waypoint's `isUnderConstruction` as it stores the site complete, so `siteOf` finds no finished site: the survey then looks at the jump gate. A stub must end the flag the same way. `leavingMembers` is also what the work releases by. |
| `construction.ts`, `constructionKeeper.ts` | A site as a project (meta#588): `readConstruction` (stored reads only; market prices through `storedRefuelPoints`), `ConstructionRepo` (`construction_setting`, `construction_sample`), `resetConstruction` for the reset watcher. `ConstructionKeeper` sends the one game call, `refreshConstructionSite`, only while armed, at most once per system every 5 minutes | gameClients, refuelPoints, marketIntelRepo, eventLog, intervalLoop |
| `retentionScheduler.ts` | `RetentionScheduler`: one bounded prune of `event_log` and `flight_observation` per tick, fixed `RETENTION_DAYS` (meta#42). What may never be deleted is the repos' call (`pruneBefore`, `pruneFlightsBefore`) | eventLog, observations |
| `testSupport/routeOverrides.ts` | `createAppWithRoutes`: `createApp` with its route policy or route registration swapped, for tests only (meta#158) | test-only |
| `testSupport/fakeClock.ts`, `testSupport/fakeGameClients.ts` | The adapters for the `Clock` and `GameClients` seams. One each, shared — not one per test file | test-only |
| `testSupport/pauseHarness.ts` | Not a second adapter: `fakeGameClients` fed an exhaustive `Record<Exclude<keyof FakeClients, "forWork">, …>` (its labelled client is itself) that counts every call (a new client method fails to compile until it is counted) and can hold one, plus a `Rig` (real app, Postgres, routes) for the pause suites (meta#197). Suites swap the app's clients with `jest.mock("../gameClients")` | fakeGameClients, createTestApp |
| `eventLog.ts` | Appends events, and **answers the questions asked of the log** — what the balance read, what the operator last asked for, what was earned, how much failed, which markets are priced against | clock, fleetEvents |
| `plannerDecision.ts` | The decision record: the scoring block's type, the two `event_log.detail` layouts, and the writer/reader pair for them. Imports nothing local | nothing |
| `pauseState.ts` | `pauseStateOf`: the pure per-ship pause read (`finishing`/`waiting`/`null`, meta#197), the mirror of the tick under Pause | autopilotState (types), shipTaskRepo (`isIdle`, `hasPendingWait`) |
| `shipTaskRepo.ts`, `contractRepo.ts`, `marketIntelRepo.ts` | Row ↔ object repos. Repos taking `Pool \| PoolClient` can join a transaction | clock; gameClients (types); contractRepo also scoring (`committedContractSpend`, meta#198) |
| `autopilotState.ts` | In-memory status/mode, read synchronously by every tick. Changed only through `AutopilotLifecycle` | nothing |
| `autopilotLifecycle.ts` | `AutopilotLifecycle`: every arm/pause/abort and the boot restore, serialized and persisted; `AutopilotStateRepo` (owns `autopilot_state`); the pure restart rule `restoredAfterRestart` | autopilotState, eventLog, anomaly (repo), transaction |
| `shipProposal.ts` | The ship worth buying (meta#518): `readShipProposal`, a read of stores only, nothing written. Yards in the systems of the copy's ships; targets held by tasks, then by each idle ship (`Planner.holdNextTarget`); each offer scored by `Planner.newShipWork`. Both choose through `Planner.freeChoice`, which runs `scoreKinds` and `chooseTarget` with scouting left out. Which kind can justify a ship is `EARNS` in `planner.ts`: **the change that starts a kind switches it on there** and scores it in `scoreKinds`/`chooseTarget` (a new field of `ScoredKinds` does not compile until `freeChoice` names it) | planner, scoring, repos, gameClients |
| `shipOrder.ts` | `ShipOrderKeeper` (meta#518): the `ship_order` row, the read with its additions, the press, the tick's part and the one `purchaseShip`. See "Buying a ship" | shipProposal, shipDetour, planner, confirmedCycles, contractRepo, eventLog, gameClients, reconcileSettle, tradeNote (`isSurelyRefused`) |
| `shipDetour.ts` | `chooseDetour`: which ship goes to a waypoint, for the next contract (meta#511) and the ship order (meta#518). Pure but for the planner | planner, shipCapability, shipTaskRepo |
| `yardRead.ts` | A scout's one forced shipyard read (meta#518), and what the stored waypoint says is there | gameClients, refuelPoints |
| `readQueue.ts` | `ReadQueue` and `readQueues()`: the limit of the public reads of our database (meta#533), one at a time, `MAX_WAITING_READS` waiting, else 503; `shared` for the list reads | nothing |
| `handControl.ts` | `handControlVerdict`: the one copy of the hand-control rule (meta#191). `GET .../autopilot/ships/:s/hand-control` answers it; fleet-service and agent-service refuse an operator's hand action by that answer instead of restating the rule. Pure | autopilotState (types only) |
| `confirmedCycles.ts` | Confirmed cycles (meta#484): the in-memory register of running ones, every write of the row's three columns, `cycle_confirmed`, `cycle_ended`, the evaluation's stamp. See "Confirmed cycles" | eventLog, clock |
| `press.ts` | The press (meta#484): `createPress`, the route's only logic. Judges by `evaluateShips`, writes task and confirmation in one bounded transaction on the lifecycle queue, sends nothing | evaluation, confirmedCycles, autopilotLifecycle, repos, the `start*Task`s |
| `manualTaskDrop.ts` | `dropManualTask`: drops the task of a manual ship on the caller's transaction and releases its contract (`ContractRepo.release`: `accepted`, owing `unitsDelivered` fewer). Used by the take route (after `settled()`, meta#289), by the tick as a backstop and by the back route (meta#191). Also ends the tasks of an old universe and later settles their contracts (`dropOldUniverseTasks`, `settleResetContracts`, meta#634) | shipTaskRepo, contractRepo, eventLog |
| `shutdown.ts` | `shutdownGracefully` (the four steps, in order, under a deadline) and `installShutdownHandlers` (SIGTERM/SIGINT → exit code) | nothing |
| `auth.ts` | `SCOPE_FLEET_CONTROL`, `SCOPE_EVENTS_WRITE`, `SCOPE_PLANNER_ADVISE`: the three scopes this service declares, one literal per route (decisions 20, 22). No verification: auth-service does that (decision 21) | nothing |
| `config.ts` | `configFromEnv()`; every numeric env var validated positive; `ANOMALY_WEBHOOK_FORMAT` validated against `WEBHOOK_FORMATS`, `ANOMALY_TELEGRAM_CHAT_ID` required iff `telegram`, a `telegram` URL shape-checked (errors never quote it); `loadIntrospectionConfig()` for the center | fs, clerk-client, webhookDelivery (format list) |
| `gameClients.ts` | Typed fetch wrappers for the three upstream services, 15s timeout (`HAND_ACCEPT_TIMEOUT_MS` 35 s for the operator's accept press only). **Owns the failure taxonomy**: every upstream error is classified here into one `UpstreamFailureKind`. **Owns the work label** (meta#476): `createGameClients` returns `UnlabelledClients` (reads, `getEarnings`, `reconcileCopy`, `forWork(label)`); only `forWork` has actions, and one private `send` makes every non-GET request | fetch |
| `workLabel.ts` | `labelOf(task)`, `acceptLabel(contract)` and `negotiateLabel(stamp)`: the work label and route every action is sent with | gameClients, contractRepo, shipTaskRepo (types) |
| `replay.ts` | CLI: re-score logged decisions under knob overrides | scoring, knobs, plannerDecision, db, lookup |
| `failureDetail.ts` | `describeFailure` (what a failure may say outside the process: an `UpstreamCallError`'s `requestLine`, else an identifier-shaped `code`/class name — never error text) and `logFailure` (full text to the container log, returns the public one) | gameClients (the error class) |

Dependency direction is strictly downward in that table's spirit: `scoring`,
`routeCost` and `plannerDecision` import nothing local but types; routines and their words never import repos
except the `ShipTask` type and `idleTask`; `knobs.ts` and `db.ts` must not
import each other (that cycle existed once; `transaction.ts` exists to break
it). `PlannerCandidate` lives in `plannerDecision.ts`, not in `planner.ts`, so
that the record module can import nothing at all: a candidate is part of the
logged record before it is part of the planner. `planner.ts` re-exports the type
for callers who look there first.

## Invariants the scheduler depends on

- **The public reads are limited** (meta#533). Each queue of `readQueue.ts` runs one read at a time and only so many wait:
  `stored` (events, knobs, model, metrics context, digest), `ships`, `ship`, `contracts`, `evaluation`, `handControl`,
  `construction`, `shipProposal`. The list queues and `shipProposal` are shared: a caller joins the read that waits, never the one under way. The queue sits around the read in the
  controller, not in middleware. The scheduler, the anomaly checks and the operator's writes call the domain functions
  directly. A request the edge proxy passed on carries `X-Forwarded-For`; the services' own calls do not, so their
  hand-control read takes no turn. **The edge must keep setting the header.** It decides about waiting, never about access.
  A new public read of the database goes into a queue. The pool (`MAX_POOL_CONNECTIONS`, `db.ts`) holds all queues at once
  and keeps room for the rest. In a read that also asks another service, ask it before Postgres, or in turn.
- **One atomic action per tick per ship.** Assign a target, *or* dispatch one
  command, *or* resolve one elapsed wait. `FleetScheduler.tick` returns after
  whichever happens first, per ship. A replan that considered a ship counts
  as that ship's action for the tick (`maybeReplan` returns the set it touched).
  Asking for a contract is not the ship's action (it may step in the same tick);
  being given the detour is (`FleetScheduler.tick`, `detoured`).
- **Material aboard is never left to other work** (meta#589). A release with a loaded hold sets `TickResult.handOver`; `saveCycleEnd` takes the ship to the operator in the transaction that idles the task.
- **A construction supply is noted like a trade, and the site is never oversupplied** (meta#589). `supplyConstruction` goes through `notedTrades` (action `supply`), so the gate below covers its lost answer. A settled supply nobody answered blocks the material (`construction_block`) until the site is read after it. A ship takes its units (`ship_task.construction_units`) under the `construction_setting` row lock before it buys, against the highest count of `construction_sample` and the stored site; a supply's answer is stored in the transaction that saves the task. `idleTask` ends a membership (`construction_site`); only the end of a cycle keeps it.
- **After an unclear trade a ship sends nothing** (meta#606). Only the routines' words call `purchase` and `sell`, and
  only on clients `FleetScheduler.advance` wrapped in `notedTrades`, so no automatic trade leaves without a note on
  `ship_task.trade_note` (`tradeUnclear.test.ts` scans the sources for another caller). The note is written before the
  call and is not on `save()`'s list. It goes at once only where `isSurelyRefused`: default is unclear. A success is
  marked `answered` in the transaction that saves the task; an unanswered one is booked by the gate (`paidUnitPrice`,
  `cycleRevenue`, the purchase mark, `trade_unclear_settled`), so do not book it anywhere else. **The gate**
  (`passTradeGate`) is first in `stepShip`, for every mode and for manual ships: an open note sends nothing, moves
  nothing, plans nothing. It settles on the tick's snapshot where the hold moved by exactly the units (no extra read),
  else on `getCopyStatus` THEN `getShip`, in that order. `listIdle`, `sendOnDetour`, `claim`, `listAccepted`,
  `committedSpend` and the floor at the purchase all count open notes; a new way to plan, move or spend must too.
  A gone ship's note goes only after a settled reconcile. The limit is `TRADE_UNCLEAR_LIMIT_MS`; what follows the
  alert is the one `takeShip` line in `limitTradeWait` (without it the ship keeps waiting and alerts again).
- **Never buy at a loss** (meta#607). One result (`resultAt`, `contractResult`, `fuelBurnt`, `deliverySeconds` in
  `contractFigures.ts`) for the purchase (`judgingAt` in `contractActions.ts`), the planner (`evaluateContract`,
  `takenUp`) and the press: price or time a contract nowhere else. The buy rule is in `resultAt` only (`buys`): whole contract while
  `goods_spent` is 0, else the rest against `on_fulfilled`. `buyOwed` judges before every batch (`quoteAt`); a
  purchase path without it must not exist. A loss returns `tooDear` and writes nothing; `leaveDearMarket` keeps the seen
  price, then changes market or puts off. `seen_prices` is what stops the circle: a market not sold at is `notSold`,
  never a price. `put_off_at` rows stay `accepted`: every reader of accepted rows must go through `takenUp` or leave them
  out (the discovery reserve does). **Figures of the rest:** `rest_units` set means `expected_profit` is counted
  against `on_fulfilled`, not `total_payment` (`paymentAhead` in `scoring.ts`; `tradeNote.openBuySpend` has the same in
  SQL), and every writer of `goods_spent` writes both with it (`addGoodsSpent(.., rest)`). **Goods aboard** are
  delivered before a contract is put off or abandoned (`leaveDearMarket`, `failTask`): the bound on what is ever bought.
  **Live reads:** `quoteAt` is the only place a purchase (contract or construction) reads a market live; `stop_reads` is persisted before the call,
  never above `MAX_STOP_READS` (2), and a price older than `MAX_STOP_PRICE_AGE_MS` is not bought on: its age is that of `stop_seen_at` (answered read or
  purchase) or of the stored row, never of `stop_read_at`, which a read stamps before it is made. Every place that drops
  the stop's fields drops it too. `ship_task.stop_read_at`, `stop_reads`, `prev_unit_price` and `paid_unit_price`
  belong to one market stop and are dropped on leaving it; the gate clears `stop_read_at` when it books a lost
  purchase. `contract.goods_spent` is written by `ContractRepo.addGoodsSpent` in two
  places only, once per purchase: the transaction that saves an answered one, and the gate's booking of an unanswered one.
- **A trade buys only against a selling price it just asked for** (meta#483). `buyTradeBatch` reads the selling market's
  stored row before every batch (never a game call; too old or not bought there: stop), and judges the buying price by
  `quoteAt`, so the two-reads-a-stop rule holds for it too. A trade row in a phase of `TRADE_BUYING` reserves
  `budget - spent` in `committedSpend`, and its open note is then left out of `openBuySpend`: one of the two, never both.
  A batch is judged by `clearsMargin` over `expectedRevenue` (`tradeBatch.ts`), whose fall of the selling price by our
  own sales is **an assumption** until `trade_sell` rows measure it. A row without `minMarginPercent` (stored before it)
  takes the knob's default. **The change that starts trading** must also give `EARNS.trade` its function (planner.ts).
  A lost purchase is booked by the gate at the price it was judged on (`bookUnclearTrade`, `estimated`). One trade per
  good and buying market (a unique index; `asteroidWaypoint` is the buying market, so `isIdle` is unchanged). The trip
  reroutes once for a better price (`trade.rerouted`); a market that no longer buys the good does not use that up.
  A sale is not decided on a price from before the ship's own last sale at the stop (`saleQuote`: `stopSeenAt`,
  `paidUnitPrice`, at most `MAX_STOP_READS` live reads that brought a price; none older than `MAX_STOP_PRICE_AGE_MS`
  decides a sale). A priceless answer stalls; a failed read (`unreadSales`) waits the same ten minutes, counted. A refused refuel follows meta#634: the buy step gives
  `refuelIfNeeded` the selling market as its goal, and `bestBuyer` counts no fuel here while the tank is short.
- **The tick walks every ship of the stored copy** (meta#198). One `getShips()` (agent-service's copy, no game call)
  per tick is the fleet: ships walked in turn, ordered by symbol, each step on that list's snapshot (no per-ship
  `getShip`). A ship new in the copy is walked from the next tick on, no restart; rows of ships not in the copy are
  never walked or planned (a live tick ends their task first, next bullet). A failed fleet read fails the tick: one `mining_tick_error` with no
  `shipSymbol`. **Per ship, in this order** (`stepShip`): the walk ends before the next ship when the loop is
  stopped, the status is no longer armed/paused, or the mode is no longer the one the walk began in (`mayGoOn`: an
  abort or a switch touches no later ship); then the step re-reads status, mode and the row: manual → skip (live
  backstop drop as before); shadow without a running confirmed cycle → that ship's preview; paused → only a recorded wait is resolved; the pin as
  before; the Pause re-check right before the dispatch stays (meta#197). **Isolation:** one ship's throw is caught for
  that ship (`stepShipIsolated`: `mining_tick_error` naming it, its own denied run) and the walk goes on; inside a
  replan each idle ship's assignment is caught the same way (`assignIsolated`: `mining_tick_error` naming it, counted
  in the replan's run; the replan goes on, `replan_executed` is still logged, a replan with such a failure does not
  reset the replan's run). Every caught failure records through `recordStepFailure` (the event plus `noteFailure`). Every event
  names the ship in hand (`mining_task_failed`, `mining_observation`, `mining_discarded_after_abort`); the tick
  source keeps one denied run per ship, reset only by that ship's clean step, plus one fleet run (`FLEET_STREAK`) for
  the fleet read; the replan keeps one run. `repeated_denied_tripped` carries `shipSymbol` when one is known and no
  `configuredShipSymbol`. **Shared reads per walk** (W6): `getKnownSystems` once, `Planner.openWalk` (balance, knobs,
  calibration) once, each system's waypoints and refuel points once (`Planner.loadSystem`: `getSystemWaypoints`,
  then one read of its stored markets, meta#394/#480), each on first use; a system whose read failed stays failed for
  the walk: every ship there gets the same error, which has one `mining_tick_error` (`alreadyRecorded`); a failed `openWalk` is one
  `mining_tick_error` (no ship) and no planning for the rest of the walk, working ships still advance. The committed
  spend is still read per decision, over the copy fleet. **`settled()` waits for one unit** (W3): the unit in flight
  is one ship's step (with the discovery pass when that ship is the taker) or a replan, not the whole walk, so take,
  back and pause wait for at most one unit, and `stop()` drains one unit because the walk ends at the next ship.
- **A gone ship's task is ended by a live tick** (meta#372). `releaseGoneShips` runs before the replan, armed or
  paused, each row its own unit and transaction (`dropGoneShipTask`, `manualTaskDrop.ts`), event
  `gone_ship_task_dropped`. The contract follows the stored copy (`goneContract`): there and inside its deadline ->
  released to `accepted`; fulfilled -> `fulfilled`; missing or expired -> stays `assigned`, never offered again. The
  row's manual flag and pin stay. An empty ship list releases nothing, shadow writes only rows with a confirmed cycle, and an unreadable copy
  fails that row like a step. The stored contracts are read once and only for a contract task (no game call).
  **Known limit:** abandon and the operator's take still release a dead contract.
- **One process drives the fleet.** `IntervalLoop`'s guard only covers this
  process; `DispatchLock` covers the rest, one key for the whole fleet (`dispatch:fleet`; a deploy stops the old
  container before the new one starts).
  **A lost lock connection** (meta#424): `held` only says what this process last
  knew, so the scheduler asks the holding session (`confirm()`, one `SELECT 1`)
  before each ship's step, the release of a gone ship, the next-contract pass and
  the replan, and ends the walk when it is gone; the next tick takes it again.
  The game call already on its way is not recalled: it lands and its result is
  saved as with pause (unless the database is down, then the next tick reads the
  copy). So an instance that takes the lock **over from another** dispatches
  nothing for `TAKEOVER_QUIET_MS` (60 s); a first holder starts at once. An
  unlock that fails destroys the session. `createPool` listens for connection
  errors: a checked-out or idle client without a listener ends the process.
  A tick that cannot take the lock
  logs `dispatch_standby` (no `shipSymbol`) once and does nothing. `stop()` drains the loop
  *before* releasing, or a standby would start dispatching alongside an
  in-flight tick. The lock holds a pooled connection for as long as it is
  held, so a `pool.end()` without a preceding `stop()` will wait forever.
- **Discovery refreshes owed units from the list it already read** (meta#279):
  `refreshFromGame` lowers an `accepted` row to the game's remaining units (never
  raises it, never touches `assigned` rows) and marks a hand-fulfilled one `fulfilled`. It also promotes a `declined` row the copy shows accepted to `accepted` (`fulfilled` if fulfilled), `operator_accepted` true, and returns those ids so discovery logs one `contract_reconciled` each, with no game call (meta#193): the heal of a crash after the game accepted, an accept by the old Accept button (agent-service direct) and a standby replica. **Known limits:** it runs only when discovery runs (skipped for a ship pinned away from contracts, manual, or not live); its `UPDATE` waits on a press's row lock (up to 35 s), so a tick that runs discovery then waits behind a slow press; the promotion and its `contract_reconciled` event are two statements (a crash between loses the event).
- **A refused deliver or fulfil is checked against the stored copy** (meta#304): `refreshFromGame` still never touches `assigned` rows, and discovery runs on idle ticks only, which a working ship never has, so a contract delivered or fulfilled by hand under a running task was never seen. In `tick`'s failure path (a successful deliver or fulfil pays no extra read; the purchase is the one exception, below), a contract task at `CONTRACT_DELIVER` or `CONTRACT_FULFILL` reads `getContracts()` (agent-service's stored copy, no game call) and `decideHandWork` (`src/contractHandWork.ts`, pure) decides: the game fulfilled it → row `fulfilled` and the task idle (one transaction); all units delivered → task to `CONTRACT_FULFILL`; partly delivered → `units_required` lowered to the task's own units plus the game's remainder (only lowers, guarded on `assigned`). Each logs `contract_reconciled` and the failure is not counted. Anything else, or a copy read that throws, is the failure path as before. A task ended this way leaves the ship idle with the contract good still aboard, as after a hand-take. **At the purchase (meta#353)**: `buyOwed` reads `getContracts()` once, right before `purchase` (not on dock, refuel or travel ticks), and runs `decideHandWork` for `CONTRACT_PURCHASE` (same rules as deliver). Only the read is in a try/catch: an unreadable copy or a contract missing from it buys as before. A non-null outcome buys nothing and returns `TickResult.handWork` (task unchanged, event `contract_hand_work`); `tick` applies it through `applyHandWork` after the discard check and saves nothing of the step; an outcome that cannot be applied is `handleTickFailure` (counted). Partly delivered lowers the row and buys the new remainder one tick later (the row owns the units owed). Goods already aboard stay in the hold after `fulfilled`/`delivered`. Not covered: a hand fulfilment during a travel leg is noticed only at the next purchase.
- **A dead contract ends at its first refused delivery** (meta#601). `reconcileHandWork` calls `endUndeliverable`
  only for verdict `rejected` or `malformed` AND a readable copy in which `goneContract` says `dead`; `fulfilled`
  still wins, the other hand-work outcomes do not. It goes through `giveContractBack`, so a new way to hold a
  contract ship past `CONTRACT_DELIVER` must reach it. Never end a contract on the copy alone; the one exception is a contract of a task a universe reset ended (`settleResetContracts`, meta#634).
- **Contract discovery runs once per tick, not once per ship.** What is on
  offer belongs to the agent, not to whichever ship is idle. `assignTarget`
  takes the tick's snapshot, so an assignment costs no ship read.
  **The taker** (meta#198, `mayDiscoverWith` in `scheduler.ts`): discovery accepts, so it spends, and runs only for an
  idle ship whose pin allows contracts (`mayTakeContract`, re-read right before the call), that can work one
  (`cannotDo(ship, "contract") === null`) and that sits in a charted system (below). No such ship: no discovery that
  tick or replan, so offers stay unseen (never recorded declined) until one appears. Tick and replan alike: once per
  tick for the fleet, for the first idle ship in walk order that passes. **Known limits:** an offer whose market or
  delivery point lies outside the taker's system is declined from that system, and one whose load is costly in the taker's hold or that breaches the reserve floor at that moment is declined (meta#465) until newer prices are read (below); which ship takes a contract when
  several could is greedy walk order (symbol order): the first idle ship whose best target is that contract claims it,
  and each later decision reads the spend the earlier claims committed.
- **`contract.taskWeight` 0 takes no new offer** (meta#639): dropped where `offers` is built, before any market read,
  so it stays unseen. Rows the game shows accepted are refreshed and recorded as before.
- **A declined offer that is still open is judged again** (meta#463), by the same pass and the same
  `evaluateContract` and rules. Due when the newest `readAt` of the system's stored rows is later than the row's
  `prices_read_at` (NULL, a row from before: once), and only from the system it is delivered in. It never reads a
  market live, records no ship as stuck when it read none, and passes the pass on where the ship cannot judge the offer.
  The accept is refused past the accept deadline and at `contract.taskWeight` 0, judged right before the call. A decline rewrites the row and appends the event only when profit (whole credits), market or reason
  differ. An accept goes through `acceptDeclined` (the press's row lock and marker), after the row was written with the
  new `prices_read_at`, so a refused call waits for newer prices. **Known limit:** a call that landed without its answer
  is healed as an operator's accept.
- **No planning outside a charted system** (meta#198). The planner reads a system's waypoints from navigation-service,
  and for a system its list does not show `charted: true` that read would walk SpaceTraders, re-sent every tick while
  it fails. So the tick, the replan and the shadow preview read `getKnownSystems()` (store-only) once and run neither
  the planner nor discovery for a ship outside a charted system: no waypoint read, no assignment, the ship stays
  without a task. One `planner_system_not_charted` `{ shipSymbol, systemSymbol }` per spell (`reportedUncharted`, in
  memory like `reportedNoTarget`: a restart reports once more). **Known limit:** the autopilot never charts a system;
  opening it on the map does, and the ship is planned on the next tick after.
- **A ship with a tank of capacity 0 flies without fuel** (meta#198: a probe). `fuelAwareRoute` gives it the direct
  hop with no range limit and `fuelUsed` 0, so mining and scout targets cost it no fuel against the floor, and no task
  refuels it (`refuelIfNeeded` returns at `current >= capacity`, 0 >= 0). A contract's cost stays priced by distance
  for every ship, as its frozen baseline is (`contractScoreOf`), which overstates a fuel-free ship's cost: the safe
  side, and a probe has no hold anyway.
- **The routine interpreter and its words are DB-free and return the next task.** `advance*Task(ctx)` takes
  `{task, ship, clients, clock}` and returns `TickResult | null`
  (`null` = nothing to do this tick: a wait still pending, or a ship still flying to another waypoint, meta#191). Anything worth remembering rides on
  `result.observations` (a flight on `result.flight`); the scheduler persists it. Never query Postgres from
  them.
- **The sell leg's model is a seam** (meta#393): `advanceMiningTask`, and `advanceContractTask` for its selling legs
  (meta#452), also take `sellModel(ship)`, which the scheduler builds from `calibrate`, the dock time
  knob and `fuelPerDistance`. It is called only when a market buys the good, so
  no other tick reads the database for it. The ranking itself is pure
  (`rankSellMarkets`, `scoring.ts`).
- **A `stalled` result is not saved** (meta#393: no sell market in reach; meta#532: a docked market without prices). The
  row keeps its age so `ship_idle` fires, the failure counts stay, and the event
  is logged once per spell, from memory like `reportedNoTarget`; the ship's next
  other result ends the spell. The entry (`stalls`) also holds the step back for
  `STALLED_REPICK_WAIT_MS` (10 min) unless its `stallKey` changed, because a
  pick reads every market. The wait gates a sell-market pick, the sell steps of mining and siphoning (`SELL`, `SIPHON_SELL`) and `CONTRACT_SELL`: in any other state the entry is dropped.
- **Persist order: task → observations → event.** Readers of an event can
  trust the state it describes is already visible. Observation writes are
  best-effort (caught, logged as `observation_write_error`); the task save is
  not. One exception: the flight row (`result.flight`, meta#392) is written
  before both and before the discard check, by `recordFlight`, which never
  throws: the ship has flown whatever happens to the task.
- **Discard after abort.** A dispatch can't be un-sent, but its result is logged as
  `mining_discarded_after_abort` and *not* saved when, by the time it returns, status is
  `aborted`, or mode is `shadow` and the ship has no running confirmed cycle. `paused` still lets the
  in-flight result land (that is what pause means), and so does arming live over a confirmed cycle. See `keepsResult()`.
- **Pause finishes the step, starts nothing, and says so** (meta#197). Under
  Pause the tick only resolves a recorded wait (`hasPendingWait`) and persists
  its result; it assigns nothing, replans nothing, and starts no step: the tick
  re-reads the live status right before `advance` (after its awaits) and returns when
  it is now paused and no wait is recorded (an abort is not handled there: its
  dispatch happens and the result is discarded). `discoverAndEvaluateContracts` takes `isArmedLive` and checks it
  before every contract and again right before each `acceptContract` (a pause landing
  in its awaits leaves the rest unseen until Resume). Awaits inside a task step before its
  own game call (a market read before a sale) count as the step in flight. The per-ship read is
  `pauseStateOf(task, status, mode, fleet)` (`pauseState.ts`): `finishing` /
  `waiting` / `null`, derived on every ship-task answer from the stored row,
  status, mode and `FleetScheduler.lastFleet` (the symbols of the scheduler's last successful fleet read, in memory,
  no read at request time): a row of a ship absent from that read reads `null` (a leftover row no tick advances,
  meta#198 T2); before any fleet read has succeeded in this process (boot, a standby replica) every non-manual row
  counts as driven. It must mirror the tick, so both
  use `isIdle` and `hasPendingWait`: change one rule, change both (a drift-guard
  test compares the read with whether a paused tick takes a step once the wait has elapsed). The
  pause state calls no client: it is a row read plus in-memory state, status and mode
  read after the rows. (The two reads' `unable` does read the stored copy, below.) A row whose wait elapsed reads `finishing` until the next
  tick; a ship in transit with no recorded wait reads `waiting`. **Pause answers
  after `scheduler.settled()`**, outside the lifecycle queue (as take does), because a
  tick that read the ship before Pause saves its result only after its game call
  returns; abort is not held up. The wire types live in the autopilot controller: `ShipTaskChange` extends the
  domain row (`ShipTaskRow`) with `pauseState` and is what the five writes (take, back, pin, unpin, press) answer, with no
  copy read; `ShipTask` extends it with the required `unable` (meta#355) and is what the two reads answer. Keep the
  read type named `ShipTask`: a differently named read type would make tsoa drop the `ShipTask` schema consumers
  generate types for. **`unable` on the reads** (meta#355) is `unableOf(ship)` (`shipCapability.ts`, the rule and
  phrases Evaluate uses) over the stored copy: the list read reads its rows first and then makes one `readShips`
  (`GET /copy/ships`, none for an empty list), the single read one `readShip` after its row (a 404 costs no call),
  both capped at `UNABLE_READ_TIMEOUT_MS` (2 s, fixed). Any failed copy read, a ship missing from the copy or a
  malformed one gives `unable: []` and the read still answers 200, with no log line (the `shortcut:` comment names
  the load and the blind spot). **Known limits:** per process (a standby replica
  would read `finishing` and advance nothing); a game call already sent when
  Pause lands still lands.
- **Idle predicate** is `asteroid_waypoint IS NULL AND contract_id IS NULL`
  (`isIdle`, `ShipTaskRepo.listIdle(shipSymbols)`, ordered by symbol). Only idle ships *of the stored
  copy* are ever (re)assigned (rows for other ships are never assigned, logged
  once unless manual or pinned, never deleted, #40; a live tick ends their task, meta#372);
  running work is never preempted.
- **`idleTask(task)` is the base for every assignment and every completion.**
  It resets task kind, phase, all targets, `failureCount`, and the cycle
  tallies. Don't build a fresh task any other way; a stale `cycleRevenue`
  carried into a new cycle corrupts the observation written at its end.
- **`asteroidWaypoint` is "where the planner sent me" for every task kind**,
  including scouts (the scout target lives there). `marketWaypoint` is the sell
  market for mining and the procurement market for contracts (on a contract's selling legs the sell market, or null
  before one is picked); `tradeSymbol` is
  the extracted good or the deliverable. Renaming the columns means a
  migration plus a change to the `/autopilot/ships/:s` response shape.
- **Two failure counters, two budgets.** `failureCount` counts consecutive
  failures that are evidence about the target (`rejected`, `malformed`,
  `internal`) and is spent against `mine.failureRetryLimit`;
  `unrelatedFailureCount` counts the ones that are evidence about the plumbing
  (`unavailable`, `credentials`, `denied`) and is spent against
  `mine.failureRetryLimit × UNRELATED_FAILURE_RETRY_MULTIPLIER`. Both reset to
  0 on any successful action. At either limit the task is abandoned via
  `idleTask` *unless* cargo is at stake. An abandoned contract goes back to
  status `accepted`.
  They are two columns and not one because one number cannot be spent against
  two budgets. Five ticks of an outage on a shared counter leaves the next
  genuine refusal one strike from abandoning a target it has never once failed
  against — and a recovery is exactly when refusals arrive, because the game
  state has moved on while the ship sat there. Fleet-wide, on the same tick.

  The multiplier is a number rather than "never give up" on purpose. A ship
  pinned to a permanently broken upstream answer is real — a market whose read
  always fails — and a scout has no cargo at stake to
  justify retrying forever. It is a tick count, not a duration: dropped timer
  fires and the 15s call timeout make 300 ticks anywhere from 25 minutes to a
  few hours, all of which outlast a deploy.
- **"Is cargo at stake?" is answered by the task kind, not by the scheduler.**
  Each `<kind>Task` module exports its own predicate — `miningCargoAtStake` (is
  `tradeSymbol` set), `contractCargoAtStake` (phase
  `CONTRACT_TRAVEL_TO_DESTINATION` or later, because a contract's `tradeSymbol`
  is set at assignment time and says nothing about the hold, meta#27), and
  `scoutCargoAtStake` (never) — and `FleetScheduler.cargoAtStake` is a switch
  over the three, the same shape as `advance`. Adding a task kind fails to
  compile until it answers, via the explicit `boolean` return type rather than
  `noImplicitReturns`, which this tsconfig does not set: widen the return to
  include `undefined` and the check silently goes away.

  This was a conditional in the scheduler enumerating contract phase names:
  the scheduler reading task internals to make a decision the task modules are the
  authority on. It also applied mining's rule to every non-contract task, which
  was right for a scout only by luck — nothing sets `tradeSymbol` on one, and a
  row that carried it would have been retried on the same target forever, on
  the strength of cargo a scout cannot hold.

- **A task's opening shape is written by its own module too.** `start*Task`
  builds it on `idleTask`, and `assignTarget` calls one of the three rather
  than filling columns in itself — it used to write `tradeSymbol`,
  `marketWaypoint` and the opening phase per kind inline, which made the
  scheduler the *author* of meanings the routines interpret. The scheduler still
  owns the transaction a contract assignment is written inside (meta#30), which
  is a different thing: when to write, not what.

  What is left of meta#75 B7 is the row itself — three kinds sharing one
  18-field shape. That needs a migration and a change to the
  `/autopilot/ships/:s` response.
- **A failed tick must not stamp `updated_at`.** `ShipTaskRepo.recordFailure`
  writes the counters and nothing else, because `updated_at` is what
  `ship_idle` measures from: stamping it made a ship that had been failing for
  half an hour look like one that had just done something. Use `save()` for a
  state change and `recordFailure()` for a failure.
- **The verdict, not the status code, is what anything branches on.**
  `gameClients.ts` classifies every failed call once, where the transport error
  and the response are both still in hand, into `unavailable` (never reached
  the game), `credentials` (a credential was rejected: ours, or the
  gateway's by the game), `denied` (the game's own `403` relayed unchanged:
  the ship is not ours), `malformed` (our request was wrong) or `rejected`
  (the game refused the action). `handleTickFailure`
  is the only consumer that branches. `UpstreamCallError.status` is read in three places that must tell "absent" from "failed" (`copyReconcile.ts`, `copyDifferences.ts`, and the copy reads (`getShip`, `getShips`, `getAgent`, `getContracts`, `getCopyStatus`), which turn the copy's 503 into `CopyNotFilledError` through `copyRead`, for Evaluate, the pin route (meta#320) and the contracts routes); `requestLine` is a rendered string for public
  event detail (#45), which nothing may parse or branch on. `server.ts`'s error handler used to re-serve one, which
  was both unreachable (no route calls an upstream service) and misleading,
  since it implied an operator's `401` might be the fleet's own expired token.

  `scheduler.ts` widens the type to `FailureVerdict` with one more case,
  `internal`: our own code threw. Use `verdictOf(err)` rather than testing
  `instanceof` again.

  This exists because all of them used to be one thing: an expired M2M token or a
  ten-minute fleet-service outage ticked `failureCount` on every ship until the
  retry limit abandoned every task in the fleet, then re-planned them onto
  targets that were never the problem (auth-design.md decision 19).

  Two classification details match documented upstream behaviour rather than
  guesses, and both are *bonus* signals — the status alone already lands on a
  safe verdict. `400` is `rejected` unless the body carries `error.fields`,
  which **only fleet-service emits** (tsoa validation); agent-service answers
  plain text and navigation-service answers RFC 9457, so their own validation
  failures read `rejected` and simply get the full retry budget. `503` is
  `credentials` only when the message says the credential is not configured,
  the sole thing separating st-gateway's two 503s — and that signal does not
  survive navigation-service, which collapses every upstream 5xx into its own
  `502`. Those gaps cost precision in an event's `failureKind`, never safety.
  Every migrated service's introspection `503` ("the authentication service
  could not process this request", decision 21) is `unavailable` — auth-service
  down, which fixes itself — and `upstreamFailure.test.ts` pins it; never let
  a message check route it to `credentials`.

  A `403` is `credentials` only when it carries the family's scope sentence
  (`MESSAGES.missingScope` from the introspection client): our machine token
  is genuine but lacks a scope, which is auth-service's grant to fix, not a
  wait and not the target. Any other `403` is
  the game's, relayed unchanged by the service we called, and is `denied`:
  the production case was `403 Agent does not own or cannot access ship
  RADOMSKY-TEST-1.` after a universe reset, logged as `credentials` and
  sending an operator to auth-service for a stale `SHIP_SYMBOL`. A `401`
  stays `credentials` whatever the body says — the game's own `401` (token
  `reset_date` mismatch) is the gateway's credential, and auth-service's to
  fix. `UNRELATED_FAILURE_KINDS` in `gameClients.ts` is the one list of
  verdicts that spend the unrelated budget; add a kind there, not in the
  scheduler.

  What must not be done is give `malformed` a shorter fuse than `rejected`:
  fleet-service and agent-service answer `404` for any unrouted path, so a
  rolling deploy produces one, and treating that as a proven-permanent bug
  would abandon the whole fleet on a single bad tick — the same failure by
  another route.
- **All work is a routine** (meta#425, meta#447, meta#448); no kind has a state machine of its own. The position is `ShipTask.phase`: every `call` step is named after a phase of
  its kind, and every phase of the kind needs one, or load refuses. A `switch` is decided in the tick that finished the
  action before it, on the task as that action left it, and is never stored. One action per tick: an action that only
  meets a precondition (orbit, dock, refuel) stays on its step, and only the interpreter writes the next phase or
  `idleTask`. Some actions set a phase themselves, to leave the order of the list: `backToTravel`, `deliver` with nothing to
  deliver (never by way of the switch: it would pick the fulfil where nothing is owed), `buyOwed` with a hold full of other goods, the end of the selling legs, and in mining the step back to
  the field (`returnToField`), no way out to the field and a refused extraction (both go on to sell). The ship snapshot a condition reads is the one from before the action. After a flight,
  `PHASE_AFTER_WAIT` picks the phase, not the routine: the two must agree, so load refuses a `goTo` that does not lead
  to the step the table names. Scout is the one kind not held to it (`FLIGHT_UNCHECKED`: the spin guard's test loops
  through a scout's flight); every later kind is. A built-in must not be able to spin after a game call: the throw
  would lose that call's result, and load cannot refuse that: every built-in switch ends in a case without `when` and
  leads to a call step or the end, and a sale stays on its step (`miningRoutineLoad.test.ts`). A routine
  that ends reports a finished cycle, except after `fulfil` (`uncounted`, meta#492). A word of one kind in
  another kind's routine is refused. A bad built-in refuses startup (`loadRoutine` runs when a `<kind>Task.ts` is
  imported, before the database or a port). What is loaded is also what `GET /autopilot/routines` answers (meta#628,
  `loadedRoutines()`): a new kind appears there by being loaded and listed in `PHASES`, with no other edit. It reads
  memory, so it has no read queue.
- **A contract ship sells what else it carries first** (meta#452), by mining's pick and sale (`selectMarket`,
  `sellGoods`), never the contract's good. A task starts at `CONTRACT_TRAVEL_TO_SELL` with other goods aboard, and
  `buyOwed` turns there when they fill the hold, so purchase and delivery never skip in turn. On those legs
  `marketWaypoint` is the sell market; leaving them puts the procurement market back. A buyer the ship cannot leave
  again is none. Room to buy into, or goods to deliver: a sale that fails, stalls or has no buyer goes on with the
  cargo kept (`contract_cargo_kept`), so selling never costs a contract that can be worked. A passing failure (`unavailable`, `credentials`) is thrown and counted until the third try (`SALE_TRIES`), then kept;
  a `rejected` one is kept at once, a `denied` one is only counted. Without room or goods, no buyer
  gives the contract back and `Planner.holdUnsellable` (in memory, an hour) keeps contracts from that ship while the
  same goods fill its hold; a refused sale counts like any failure. `buyOwed` gives a contract past its deadline back.
- **A foreign phase throws.** `advanceMiningTask` on a `SCOUT_*` phase throws
  rather than returning `null`, so a corrupt row is counted as a failure and
  eventually reassigned instead of stalling silently forever.
- **Contract assignment is transactional** (`withTransaction`): contract status
  → `assigned` and the `ship_task` write commit together, or neither does.
  `listAccepted()` only returns `accepted`, so an orphaned `assigned` row is
  invisible to the planner forever.
- **Errors from the fleet read, the replan and other calls before a task step are infra errors**: the tick's own (fleet read,
  replan) are caught by the loop's `onError`, a ship step's by `stepShipIsolated`, each → `mining_tick_error` without
  a failure count. Only throws inside `advance()` count against the target.
- **The autopilot is a second setter of the manual flag** (meta#137): in live mode or a running confirmed cycle, `handleTickFailure` takes the ship (`takeAfterDenied`) once its denied run, from its own `advance` only, reaches `REPEATED_DENIED_THRESHOLD` (`>=`, so a failed take retries on the next denial; no knob). It runs after the failure's own write (never inside `noteFailure`, or an abandon's stale write would follow the drop and release a contract twice), in one transaction: `takeManualControl`, `ship_manual_control_taken` `{ actor: AUTOPILOT_ACTOR ("system:autopilot"), reason: "repeated_denied" }` only when the flag changed, then `dropManualTask` always. It never calls `settled()` (it runs inside the unit in flight) and a throw is logged, never ends the walk. Inside that transaction, once it holds the connection and the row, it asks `keepsResult` again (meta#424: an abort or a switch to shadow while it waited writes nothing; a pause does not stop it), and a committed take clears the ship's denied run, so a ship handed back needs five new refusals. Shadow takes only a ship in a running confirmed cycle (meta#484); a denial from the fleet read, planner, discovery or a replan only alerts. Only the operator clears the flag (back route). A fleet-wide denial takes every ship.
- **A manual ship is never driven** (meta#191). Its step looks the flag up
  first and returns, so no planner, shadow log, discovery
  or dispatch happens for it; `listIdle` and `listOtherShipSymbols` leave
  manual rows out; `assignTarget` re-reads the flag after the planner's await;
  `ship_idle` and `consecutive_failures` skip it. Its task is dropped
  (`dropManualTask`: row `FOR UPDATE`, contract released, `idleTask`, one
  `manual_task_dropped`) by the take route, in every mode, so both task reads
  show the ship idle once take has answered (meta#289); the first live tick
  and back drop it too as backstops, and never twice. The take route awaits
  `FleetScheduler.settled()` and only then drops, in a second transaction after
  the flag's: the tick in flight when the flag lands finishes its one action,
  as with pause, and nothing is dispatched once take has answered (meta#198: `settled()` waits for the unit in
  flight, one ship's step, and every later step re-reads the row). The order
  is the fix: a tick that read the ship before take saves its result
  unchecked, and saving it over an already dropped row would put the released
  contract back to work with its delivered units subtracted twice. Back
  awaits `settled()` before its drop for the same reason. Every take drops,
  a repeat take included, which heals a take that crashed between the two
  transactions; a thrown drop fails the take with a 500 (the flag is saved,
  a retry drops). Take (like back) also releases the contract of a leftover
  row for a ship this service does not dispatch. **Known limit:** with two
  replicas `settled()` waits only for this process's tick, so a standby
  serving take could drop while the lock holder's tick is mid-deliver, and
  its save would put the task back with the released contract owing too many
  units. Production runs one container; back has the same limit.
- **There are two spend paths for a contract accept: discovery and the operator's press** (meta#193; discovery's accept of an offer it declined before shares the press's row lock and marker, `acceptDeclined`, meta#463). The press (`POST .../autopilot/contracts/:c/accept`, `acceptByHand`) makes **exactly one game call per press, and a repeat press, a retry, a double click, two tabs or a replica never makes another**. How: (1) one transaction holds the row `FOR UPDATE` for the whole press (a pooled connection held up to 35 s, accepted: an operator's rare press), so a second press, on any replica, waits and then finds the row no longer `declined`, which answers its state with no call and no event; (2) the stored copy is read first (no game call; a copy that does not exist answers 503, never a blind call), and an offer it shows accepted is recorded with no call; (3) refusals before any call, in this one order: `expired` (offer gone or past `deadlineToAccept`), the block of an earlier attempt (below), `not-workable`, `contracts-off` (`contract.taskWeight` 0: the operator's ruling bypasses the profit threshold only); (4) the **marker is written first**: `contract_accept_attempted` `{ contractId, outcome: "started" | "refused", actor, attemptedAt }` (it records an attempt, not a failure: every press that reaches the call leaves one, a successful one too, and the public events feed shows it before `contract_accepted`) is appended and committed on its own pooled connection (committed on its own; the press's transaction and row lock stay open; stamped once that connection is held) BEFORE the call, so a process killed mid-call, a lost connection, a plain error from the call or a deploy leaves it standing, and a marker that cannot be written is a 500 with **no call at all**; (5) one `acceptContract(id, HAND_ACCEPT_TIMEOUT_MS)` with a 35 s timeout (agent-service waits 30 s, the default 15 s would lie about the outcome); (6) on success the row update is guarded on `declined` and the `contract_accepted` event (`by: "operator"`, `actor`, `previousStatus`, `gameCall`; the same type, because `fleetEvents.ts` sums its `payment` as earnings) is appended only when it changed the row; the marker is then irrelevant (the row is no longer `declined`). `unavailable`, any failure that is not a game rejection and any error class leave the marker as the only trace (409 `outcome-pending` to the next press, 502 `outcome-unknown` to this one); a game `rejected` re-reads the copy once (accepted: recorded; gone or past the deadline: 409 `expired`; else a second marker `outcome: "refused"` and 409 `refused`). **The block**: a press is blocked (409 `outcome-pending`, no call, no event) while a marker exists and `getCopyStatus().lastReconciledAt` is null or not later than the latest marker's time plus `ACCEPT_SETTLE_MS` (`isAcceptBlocked`), the sum of three named constants: `HAND_ACCEPT_TIMEOUT_MS` 35 s (our wait), `GATEWAY_SLACK_MS` 30 s (agent-service waits up to 30 s on the gateway, plus its queue) and `COPY_WALK_BUDGET_MS` 70 s (`lastReconciledAt` is the SETTLE time after the ships and contracts walks, agent-service's reconcile code, so a contract row may have been read up to a whole walk earlier; 10 s of it is for the two services' clock skew). Total 135 s, fixed, no knob. If the copy ever holds more than about 2,000 contracts the walk outgrows its budget: raise `COPY_WALK_BUDGET_MS`. The list shows `notAcceptableReason: "outcome-pending"`. The block lives in the event log (30 days of retention, no column, no timer; `acceptAttemptedAt` has no lower time bound, so the type is in `LATEST_ROW_KEPT_TYPES`: the prune keeps the newest marker overall, not one per contract, so an older contract's marker goes after 30 days, which presumes a reconcile ran in that time), so a restart keeps it. Order of a press's checks, the same as in (1) to (5): in-flight cap (409 `busy`), row (not `declined`: state, no call), copy read (503 when not filled, never a blind call; accepted in the copy: recorded with no call), expired or gone (409 `expired`), the block (409 `outcome-pending`), `not-workable`, `contracts-off`, marker, call. A block never hides an expiry. A crash after the game accepted leaves the row `declined`; `refreshFromGame` promotes it. **The only way a second call can still happen:** a NEW operator press at least 135 s after the earlier call started, after a full reconcile settled, with the game still showing the contract unaccepted in that reconcile, AND the earlier request still executing at the game after that reconcile read it: a request held at the gateway or in agent-service for more than 65 s after the call started, a walk longer than its 70 s budget, or clocks more than 10 s apart. Never from a repeat press, a retry, a double click, two tabs, a replica, a restart or a death mid-call inside the window. **Pool:** a press holds one pooled connection for the whole press and takes a second for the marker, and the pool has no connection timeout while the dispatch lock holds one for good, so an unbounded burst (queued presses each holding a connection on a row lock whose holder waits for the marker's) could freeze the service's database use. `MAX_PRESSES_IN_FLIGHT` (2, fixed, per process) bounds it: a third concurrent press answers 409 `busy` before it takes a connection, a lock or makes a call (a replica has its own cap, and a pool of `MAX_POOL_CONNECTIONS`, 20). **The reserve floor is judged when the autopilot accepts and again at assignment** (meta#465): a press does not check it, so a hand-accepted contract waits at assignment. Discovery reads the copy's ships itself (stored read, not the tick's list, so a purchase earlier in the tick is not counted twice) and holds back `committedSpend` of them plus `totalPayment - expectedProfit` of every `accepted` row the game still lists unfulfilled and before its deadline (`goneContract`; the `accepted` flag is not asked, the copy can lag); the offer's own advance counts, as do advances accepted earlier in the pass. A refusal is recorded `declined` with `contract_evaluated` `reason: "reserve-floor"`, judged again only on newer prices (meta#463). `contractActions.ts` checks the floor again before each purchase (meta#472). `GET .../autopilot/contracts` (`listContractDecisions`) makes no game call: declined rows whose offer is open in the copy, accepted unassigned rows with `waiting` (`not-workable`, `not-live`, `manual` (the copy fleet has ships and none is out of manual control, meta#198), `pinned-away` (every ship out of it is pinned away from contracts; a copy with no ships is neither), `reserve-floor`, checked in that order; one copy ship-list read, the committed spend over that fleet; the floor uses `contractBreachesReserveFloor`, the same function `scoreContracts` uses). `declined`'s reason: `unworkable` when there is no procurement market, else the stored `contract.decline_reason` (`reserve-floor`, meta#472; NULL on older rows and every other decline), else `below-threshold`: below the minimum when it was evaluated, the knob may have moved. The list is public (meta#199); the press needs `fleet:control` and `kind: "operator"`; both are omitted without a scheduler. `operator_accepted` (`ContractRecord.operatorAccepted`) is the one stored fact: `scoreContracts` treats such a contract as viable whatever the sign of its score while `contract.taskWeight` > 0 and the floor allows it, and it wins over mining, scouting and unflagged contracts in `assignTarget` (a pin to another kind still wins; several: highest per-ship `expectedProfit` (meta#321), then id); `planner_assignment` records `operatorAccepted: true`; `evaluateShip` lists it first at 0% with its real credits per hour and measures the others against the best positive score. `release()` leaves the flag, so a contract released by take/back wins again.
- **Evaluate makes no game call and changes nothing** (meta#192; `stamp`, meta#484, is a row read). `GET /planner/evaluation` reads only stores:
  `getShips` (`/copy/ships`), `getAgent`, `getKnownSystems` (navigation-service `/systems`, answered from its store)
  once per request and `getSystemWaypoints` once per system that list shows as `charted: true` (served from its
  cache; an uncharted system would make it walk SpaceTraders, so a ship there answers `system-not-charted` and costs
  no read), one `getStoredMarkets` per such system (meta#394/#480, stored only, no game call), plus
  Postgres reads, plus one `getContracts` (the copy) only while a contract is accepted or an asked ship has an interrupted contract task (meta#484): `proposal`,
  `options` and `offOptions` leave out one `goneContract` does not call `live`; a failed read filters nothing, and
  `assignTarget` drops the same ones by the same rule (`deliverableRows`, `goneContract.ts`, meta#473; one `GET /copy/contracts` per decision while a row is `accepted`; a failed read assigns no contract in that decision, mining and scouting go on). It never calls `getFreshMarket`, `getShip`, `reconcileCopy`,
  `getCopyStatus` or any action, and writes no task, pin or event; `evaluation.test.ts` pins the exact calls over the
  real client and the stub. It is public (`ignoreCredentials()`, meta#199: a signed-out visitor sees what the
  fleet is doing): it uses this service's own machine token, never the caller's header, so a visitor causes exactly the
  calls an operator does, and `evaluation.test.ts` pins that. `Planner.evaluateShip` is the same scoring step
  `assignTarget` decides by (`scoreKinds`; `contractScoreOf` and `scoutCandidate` are shared with the current-target
  score), so the two cannot drift. **`proposal` (meta#484)** is `chooseTarget`, the one function `assignTarget`
  chooses between kinds by (pin, `cannotDo`, ties, hand-accept). A ship with a running cycle or a Live task has none; an interrupted one has its own task if it can go on, else that choice. **`offOptions`**
  scores a kind whose task weight is 0 again at weight 1, so every other viability rule applies unchanged. `creditsPerHour` is the planner's weighted score, rounded to 2 decimals;
  `differencePercent` to 1. The answer carries no credits, knobs, candidates or positions. `ships` is declared
  `unknown` and read by hand (at most `MAX_EVALUATED_SHIPS` = 100 distinct symbols, a fixed bound). An upstream
  failure is answered `503` (the copy's own, no copy yet) or `502`, with fixed wording and the full error in the
  container log only. **Contracts are scored per ship** (meta#321): see "A contract is scored from each ship's own position" below. **A ship's capability (meta#320)** is `shipCapability.cannotDo(ship, kind)`: pure, fixed constants, read from the stored ship copy (`mounts`, `cargo.capacity`), never the game. `assignTarget` masks every kind it refuses, pinned or not (meta#198: a probe pinned to mining gets `none`), and `Planner.evaluateShip` drops the same kinds' options before `best` is picked, by the same `cannotDo` call, so the two cannot drift; `evaluateShips` reports them as `unable` with the reason. `scoreKinds` is untouched. **The floor credits are shared too** (meta#198): `loadShared(fleet)` reads the committed contract spend of the copy's ships, so Evaluate judges the reserve floor on the planner's own number.
- **A pin is a hard constraint, changed only by the pin routes, and the assignment write is the guard** (meta#192).
  `ship_task.pinned_kind` (`ShipTask.pinnedKind`, one of `TaskKind`, nullable, required on the type) is written by
  `POST .../ships/:s/pin|unpin` (`ShipTaskRepo.setPin`, row locked first, event in the same transaction) and
  nothing else: `save()` and `recordFailure()` never list it and `idleTask` spreads the row, so it survives every
  assignment, completion, pause, abort, restart and manual spell. `Planner.assignTarget({ pin })` masks the other
  kinds before comparing (the tie rules are unchanged) and answers `none`, never another kind, when the pinned
  kind has nothing viable; `taskKindOf` is the one place the planner's `mine` meets the stored `mining`. The
  tick, the fleet replan and the shadow preview all pass the row's pin. **Every assignment save (mine, scout,
  contract) runs in one transaction that first locks the ship's row (`getForUpdate`) and re-checks the manual flag
  and the pin against the assignment about to be written**: a pin or take committed before that lock discards the
  decision (`planner_discarded_pin_changed`, `planner_discarded_manual_ship`), one committed after it lets that one
  assignment stand (no preemption). Lock order: ship_task row, then contract. `planner_assignment` is logged
  inside that transaction, after the check. A ship pinned away from contracts never triggers contract discovery
  (tick: skipped; replan: runs only when some idle ship may take a contract; both re-read the pin right before the discovery call, `mayTakeContract`), which is what keeps `acceptContract`
  from spending credits for work the operator ruled out. A ship with nothing viable logs
  `planner_no_viable_target` (with `pinnedKind` when pinned) once per (ship, pin-or-none) from an in-memory map
  (`reportedNoTarget`), cleared by an assignment or a changed pin, and writes no repeat `planner_assignment`. `ship_idle` skips every ship with no task
  (`isIdle`: a pool ship, or a pinned one the operator chose to wait, meta#198). A pin on a ship this service does not dispatch is stored and
  shown, and its row is left out of the stale-row warning like a manual one. Events: `ship_pinned`, `ship_unpinned`,
  `planner_discarded_pin_changed`. **Every ship, pinned or not** (meta#198 W7), logs that pair once per (ship,
  pin-or-none) spell, so N pool ships with nothing to do do not log 2N rows a tick. **Known limits:** a pin committing during the accept call itself (after the re-read) still lets that accept finish: discovery has no row lock; the once-per-pin memory is per process (a restart reports once
  more); pin, unpin, pin again between two ticks of a ship that reported `none` is not reported a second time;
  contracts are scored per ship from that ship's own position (meta#321). **Capability (meta#320):** the pin route refuses (409) a kind `cannotDo` rules out, after one `readShip` (`getShip`, wrapped in `copyRead`, read before the transaction: no HTTP under the row lock; 404 / 503 / 502 as Evaluate answers). `assignTarget` masks capability for pinned and unpinned ships alike (meta#198), so a ship pinned then losing a part gets `none`, never the pinned kind it can no longer do.

## Asking for a contract (meta#511)

- **One rule** (`NextContractKeeper.judge`) for the tick, `GET /autopilot/contracts` and the press. No game call. It reads
  status, `contract.taskWeight`, the request row, the copy's last reconcile (only for a `sent` or `offered` row past
  the pause, and before the list it vouches for), the stored contracts, ships, the task rows, then `getStoredWaypoints` (no token, 2 s).
  While nobody is at a faction waypoint the detour also reads, for a ship that might go, the agent copy, knobs,
  calibration and stored markets.
- **A stored contract holds the place** when unfulfilled and accepted (or `accepted`/`assigned` in our table: the copy
  missed the accept) before its deadline, or open for accepting. An unreadable date counts as ahead. Our table alone
  never holds it.
- **One request.** `contract_request` has one row; its `stamp` is the turn, taken by one guarded write before the call.
  The write also refuses a `sent` row that the pause and a reconcile have not both freed, so the row alone holds a request in flight, across processes and restarts; the read shows `asking` for one of its own, for display only. A press then answers `already-sent`.
  A failed write sends nothing. Status, mode, manual and the weight are read again after the turn (`unsent`, no pause),
  and a turn older than 60 s by then sends nothing either: a read that hung may outlast what keeps the row held.
  No `await` between the status check and the call.
- **The pause** is 5 minutes. `refused` (`rejected`, `denied`, `malformed`, `credentials`) waits only that. `sent`
  (unclear, or a death in the call) and an `offered` contract missing from the list also wait for a reconcile
  (`isAcceptBlocked`); with the reconcile timer at 0 that needs a reconcile by hand or a restart. The row is not
  emptied at a universe reset.
- **The tick** (armed, before replan and walk, its own unit) judges once per 30 s, on every tick while waiting for a
  ship. Its errors stay inside it and never count for `repeated_denied`. Live sends, shadow only logs.
- **Pause, abort and take** also await `settled()` of this module, so none answers while a press's request is under way.
- **Which ship:** not in flight, not manual, at a waypoint with a `faction`. Waypoints that refused in the last hour
  last (in memory), then the system of the ship discovery would judge from, docked, symbol.
- **The detour** (`detour`, no ship at a faction waypoint): an ordinary scout task, so no new kind or phase; targets
  are faction waypoints with a marketplace, not refused in the last hour. A scout heading to one is awaited; else the
  nearest scout (on a scout task, or idle and pinned to scouting or able to do nothing else), a busy one remembered in
  memory until its stop ends; else the nearest idle ship with no pin or pinned to scouting. The choice is `chooseDetour`
  (`shipDetour.ts`), shared with the ship order. In shadow only a confirmed
  cycle's scout counts as moving; anything else is `needs-detour`. The way is judged by `Planner.nearestScout`
  (reachable with a way out, reserve floor, held after refusals; not the scout value knobs), from stored waypoints and
  markets only. `FleetScheduler.sendOnDetour` writes it under the row lock: armed Live (for a ship order in shadow too, where it starts a confirmed cycle), not manual, idle, pin.
- Events are `negotiation_*`, not `contract_*`: that prefix counts as task progress (`fleetEvents.ts`).

## Buying a ship (meta#518)

- **One path buys a ship:** `ShipOrderKeeper.buy`. The press writes the order on the lifecycle queue and sends nothing.
- **Never twice.** One row (`ship_order`, not emptied at a universe reset, its `stamp` only rises). `state = 'buying'` is
  committed before `purchaseShip`, then status, mode, the register and `loop.stopped` are read with **no await** before
  the call. Nothing retries. Only `isSurelyRefused` reads as refused; all else is `unclear`, as is a `buying` row found
  later. Both settle (tick, read, press; also while aborted) once a reconcile is past the call (`isUnreconciled`) by
  comparing ship symbols with `fleet_before`; nothing is sent.
- **Alive is memory** (`ConfirmedCycles.openOrder`): `clear()` (abort, arm Live), a restart and a change of mode end an
  open order; so do `ORDER_TTL_MS` (2 h) from the press. A dead open row reads `ended`.
- **A universe reset ends it** (`endAtReset`, in the transaction that drops the old tasks), and the mark itself refuses an
  order pressed before `universe_reset.seen_at`.
- **The press's write is bounded** (connection before the lifecycle queue, lock and statement timeout): an abort waits
  behind it. A timeout answers 503 with nothing written.
- **One press at a time** per process, a second one answers `409 busy` before any work: queued presses would fill the
  pool while they wait, and the tick an abort drains needs a connection.
- **No credits twice.** While `buying`/`unclear`, `priceLimitOf(shown_price)` is in `ContractRepo.openPurchases`, which
  `committedSpend` includes and a contract's buy step reads. A new path that spends reads one of the two
  (`openPurchases.test.ts`). Refuelling asks no floor at all. An open order reserves
  nothing; at the yard the floor is judged on the credits left after the committed spend.
- **The tick** (armed, before replan and walk, its own unit, before the next contract,
  which sends neither the ship it sent nor the one that waits) reads nothing without an open order. A ship at the yard,
  any, is never commanded; while the order stays open an idle one of them is left out of the walk and the replan (`detoured`). One
  flight per order, by `sendOnDetour`; in shadow it is a confirmed cycle started in the same transaction.
- A failed yard read or store keeps the order open and waits `YARD_RETRY_MS` (memory).
- **Game calls:** read, press and wait none; an order costs one yard read and one purchase.
  A yard that does not answer is asked again each minute (at most 120 reads), and a flying scout reads its own yards.

## Confirmed cycles (meta#484)

- **One gate.** `stepShip` drives a ship in shadow only when `ConfirmedCycles.runs(ship, row.cycle_id)`; else it previews.
  Running lives in that in-memory register only, so a restart drives nothing. Never fill it from the database.
- **The columns** `confirmed_cycle`, `confirm_stamp`, `bought_cycle` are written by `confirmedCycles.ts` only, never by
  `save()` or `recordFailure()`, and are not on `ShipTask`. Confirming: `startConfirmedCycle` in the transaction that
  writes the task, then `register.start` after the commit.
- **A cycle ends in the transaction that ends its task** (`endConfirmedCycle`): `completed` (`saveCycleEnd`,
  `applyHandWork` fulfilled), `failed` (`failTask`), `taken` (`dropManualTask`), `ship-gone` (`dropGoneShipTask`), `replaced` (the press),
  `taken-over-by-live` (the arm-live transaction, every confirmed row), `out-of-range` (`giveContractBack`, meta#490). A new way to end a task must call it.
- **One cycle of a contract is one delivery**: a result without an identity releases the contract (`accepted`, owing
  what was delivered less) instead of starting the next trip.
- **At most one purchase per confirmed cycle.** `bought_cycle` is written right before `purchase` and cleared where
  `isSurelyRefused` (a `429` too), on an answered batch that another follows (meta#472), and by the trade gate where
  nothing was bought or a batch is still to come. A running cycle with the mark delivers the goods if aboard, else sends
  nothing and counts a slow failure. In Live the mark does not gate: the trade note does (meta#606).
- **No trade is larger than the trade volume** (meta#472), and `tradeBatch.ts` is the one place that splits: one batch a
  tick, the step stays. Purchases read the stored market row (no game call), the live one where that shows no prices or
  after a failure; sales use the live read they already make. No volume known: one trade, as before. Before each
  contract purchase, volume known or not, credits (less unclear purchases) minus
  `units x max(price judged at, price the last batch paid)` must keep `credit.reserveFloor` (meta#638); else the ship
  delivers what is aboard, or gives the contract back with nothing aboard. The price judged at is `quoteAt`'s: the
  listed one on a live read or a stored row, its guess after a purchase. Where the money above the floor pays less than
  two batches, a batch is bought only on a price read live in that step, also after a refused purchase with nothing paid
  yet; with no read left the ship delivers what is aboard, else gives the contract back (`contract_reserve_floor`, held off
  that contract for an hour). An unclear purchase is noted at the same price the floor counted. A price that jumps
  between the read and the purchase can still go below the floor, as can one that rose unseen where the money above it
  paid two batches. Construction has its own check (`constructionActions.ts`).
- **Stamp** = `confirm_stamp`, plus `r` while running. The evaluation reads it first.
- **The press** (`press.ts`) has no offer rules of its own: it compares with `evaluateShips`, so change the
  evaluation and the press follows. It reads the contracts itself, because the evaluation swallows that failure. Its
  write is one lifecycle-queue entry with `lock_timeout`/`statement_timeout` 2 s and the pool connection checked out
  before it (an abort waits behind it); under the row lock it rechecks mode, stamp, manual, pin and that the row did
  not move (`outdated`). Presses run one at a time, so two cannot both pass the reserve floor.
- **Continuing** keeps the identity; the phase moves only where the goods or the game say so (`continuation`); **replacing** ends the old cycle `replaced` and lets the
  contract go by `goneContract`.
- **The floor for other work**: for a ship with an interrupted contract task the evaluation (and so the press) scores
  everything but the continuation without that contract's own committed spend, because replacing releases it. An
  accepted row is judged as owing no more than the copy says.
- In shadow, `releaseGoneShips` and the manual-task backstop touch confirmed rows only.
- Hand-control and `pauseStateOf` take `runs`: a running cycle reads as live.

## The work label and the cycle identity (meta#476)

- **Every action that can move credits is labelled.** `X-Work-Kind` (the task's kind), `X-Work-Cycle`,
  `X-Work-Contract` on contract work. Orbit, dock, navigate, survey, extract and deliver carry them too. An action on
  the unlabelled client does not compile; the task steps get a labelled one from `FleetScheduler.advance`. `forWork` is called
  in four places: `advance`, discovery's accept, the press and the cycle report. Never add a non-GET request beside `send`:
  `workLabel.test.ts` walks the clients' keys.
- **No step without a stored identity.** `ship_task.cycle_id` is made in one place, `ShipTaskRepo.ensureCycle`, called
  by `stepShip` when the row has none: after the wait check, before the last Pause check, outside the `try` around
  `advance` (a failed write sends nothing and counts nothing against the target), followed by `mayGoOn`. It leaves
  `updated_at` alone. From there the step uses the task that holds it, or `save()` would write null back.
- **One cycle** is a mining run, a contract trip with its delivery (the last includes the fulfil) or a scout assignment.
  It ends where the task goes idle (`idleTask`) and, in the `deliver` action, when units are still owed or the delivery is
  skipped. Restart, pause, abort, a step back to travel and hand work that keeps the task keep it.
  **Known limit:** after a lost answer to the last delivery with a lagging copy, the fulfil can carry an identity of its
  own; the contract id still ties it to its contract.
- **An accept** is one send with no ship task: cycle `accept-<contractId>` (`acceptLabel`, `workLabel.ts`).
- **Roll forward only.** An older image leaves identities on the rows that a later cycle would reuse: one from before
  meta#476 also sends no labels, and one from between meta#476 and meta#492 labels but never clears `cycle_began_at`. If it was rolled back anyway, run `UPDATE ship_task SET cycle_id = NULL, cycle_began_at = NULL` with
  the service stopped before the new image starts.
- **`profit_drop`** judges `money.net - byHandNet - unattributedNet` per hour of `GET /earnings?hours=6` (5 s). The
  answer is checked before it is judged, and every failure is one `earnings_read_error` line and no reason: a throw
  would end the anomaly tick, and a renamed field would read as `NaN` and fire.

- **`GET /metrics/context`** is always registered and answers `rollups: []` (meta#476): the rollup, its loop and
  `METRICS_ROLLUP_INTERVAL_MS` are gone. `rollupLimit` stays declared and ignored until ai-service and
  spacetraders-mcp-server stop reading the field. A database may still hold `metrics_rollup`: nothing names it, and
  dropping it is a separate decision.

## Autopilot lifecycle and restarts (Q29)

- **Status and mode are persisted; live never survives a restart.** One row in
  `autopilot_state`. A boot restores it through `restoredAfterRestart`: armed
  or paused *live* comes back armed or paused *shadow*, writes the downgrade
  back, logs the lifecycle event with actor `system:restart`, and records one
  `autopilot_resumed_in_shadow` anomaly — all in one transaction. Shadow,
  aborted and never-armed come back unchanged and raise nothing (shadow still
  logs its `armed`/`paused` restart event). Resuming live without the owner is
  the one thing a restart must never do; `autopilotRestart.test.ts` pins it.
  **It fails closed by shape:** armed/paused restore as shadow *whatever* the
  stored mode is (anything but exactly `shadow` counts as a downgrade and
  raises the anomaly), and an unknown status restores as disarmed. Never
  rewrite it as "if live then shadow". The anomaly carries `lastWrittenBy`
  and `lastWrittenAt` from the row, because a pause or abort that failed to
  persist leaves an older live row behind.
  The anomaly is delivered by the anomaly loop's `redeliverMissed`, not
  inline, and does not request a replan.
- **Every lifecycle change goes through `AutopilotLifecycle`**, never
  `state.arm()` from a route. It is one queue, restore first, so an arm during
  startup lands after the restore, and two requests cannot interleave memory
  and row. Direction decides the order: **arm persists then takes effect;
  pause and abort take effect then persist** (abort also drains the fleet loop
  before persisting). A Postgres failure therefore never leaves the process
  *more* active than its row, and the row is one a restart downgrades anyway.
- **`GET /autopilot/status` awaits the restore**, and so do the two ship task reads (they swallow a failed restore like `status`, so the answer is read against the downgraded state); the entrypoint awaits it
  before `listen`, and exits 1 if it failed (the orchestrator retries).
- **Shutdown is not an abort.** `shutdownStepsFor` runs: close the lifecycle
  (later changes answer 503; accepted ones finish persisting) → stop all of the
  schedulers (each drains its tick; the fleet loop releases its lock)
  → `server.close()` → `pool.end()`. The lifecycle closes first so nothing can
  `start()` a loop after it has been stopped, and the pool closes last because
  `DispatchLock` holds a pooled connection (see above). A step that throws
  doesn't stop the rest; the whole thing is bounded by `SHUTDOWN_TIMEOUT_MS`
  (8 s, under `docker stop`'s 10 s default and the deploy's `-t 9`), and the
  exit code is 0 only if every step finished cleanly. Production is Docker on
  EC2, not ECS: only `docker stop` and a host reboot send SIGTERM; `docker rm
  -f` is SIGKILL. The deadline does not outlast a tick (15 s is per upstream
  call), so do not move anything that must survive shutdown after step 1.

- **The heartbeat (meta#48)** is `GET /api/automation/heartbeat`: 503 only while armed with no completed tick in
  `HEARTBEAT_STALE_MS` (5 min, a constant). The scheduler stamps `lastTickCompletedAt` in `runTick`, after `tick()`
  returned and only while the dispatch lock is held, so a throwing tick and a standby never look healthy. No grace
  after a restart: the alarm outside absorbs it, and a crash loop must not look healthy. A host timer reads it on the
  container network (CloudFront does not forward the path), so keep the path and its 200/503.

## Scheduler tick order

`tick()` in `scheduler.ts`, in order: status not armed/paused → return; dispatch lock (`dispatch:fleet`); `getShips()`
(before that read, after the lock: `dropOldUniverseTasks` where a reset was seen, and the settling of its contracts, see "Universe reset"; the fleet, ordered by symbol; a throw fails the tick); armed live → `maybeReplan` as one unit (both a debounced
request and the periodic interval are checked here; the request flag is cleared either way; idle ships of the fleet
list, in symbol order, from their snapshots); then for each ship, as one unit (`stepShipIsolated`, a throw is that
ship's): walk may not go on (`mayGoOn`) → return; replanned this tick → next ship; then `stepShip`: re-read status and
mode; row (read-only `get`) manual → in live mode drop a task it still holds, next; shadow mode → that ship's preview
(armed only; logs `planner_shadow_assignment` only when that ship's kind or target changes, baselines in memory per
ship, reset on arm, switch, pause and stop; each ship previewed alone, so several may preview the same contract);
load/create task; idle (armed only) → system not charted → next (meta#198), discovery once
per tick for the first ship that may take and can work a contract, the walk's planner read, assign; paused and no pending wait
(`hasPendingWait`) → next; wait not elapsed (`waitingUntil` after `clock.now()`) → next (meta#312; armed and paused
alike); no `cycleId` → `ensureCycle`, then `mayGoOn` (meta#476); Pause re-check; `advance` on the snapshot (a throw: `reconcileHandWork` for a contract task at
DELIVER/FULFILL, else `handleTickFailure`); discard check; a `handWork` result (the purchase found the contract settled
by hand, meta#353) → `applyHandWork`, no persist; persist.

Replan debounce: `lastReplanAt` gates requests (`replan.debounceSeconds`), the
periodic fallback is measured from `lastReplanAt ?? startedAt` so a fresh arm
never fires one immediately.

## IntervalLoop

Every scheduler (`FleetScheduler`, `AnomalyScheduler`, `RetentionScheduler`)
wraps an `IntervalLoop`. Semantics you can rely on:

- A timer firing while a tick is in flight is dropped, not queued.
- `stop()` sets `stopped`, clears the timer, and resolves only after the
  in-flight tick finishes. Long ticks poll `loop.stopped` between awaits to
  avoid writing after a stop (the anomaly tick does this before every write).
- `start()` clears `stopped`. **This is the fix for "re-arm after abort never
  ticks again"**; if you add a scheduler, use `IntervalLoop`, don't hand-roll.
- `runOnce()` drains any in-flight tick then runs exactly one. Exposed to tests
  as `app.locals.forceAnomalyTick`. There is deliberately no `await` between
  a test's state mutation and `forceTick`, so no timer tick can interleave.
- `settled()` resolves once no tick is in flight and never starts one. `FleetScheduler.settled()` is narrower
  (meta#198): it waits for the unit of work in flight (one ship's step, a replan), not the loop's whole tick; that is
  what the take, back and pause routes wait on (meta#191, meta#197).
- The error callback's own rejection is swallowed (it is usually an event-log
  write, which can itself fail).

## Planner and scoring

- `Planner.loadContext(systemSymbol)` is one waypoint fetch, one
  agent fetch, one knob read, one calibration. Every arm of a decision scores
  against the *same* context. `assignTarget` loads it once; contract discovery
  loads one more when there is something new to evaluate (and reads every
  market once, then calls the *pure* `evaluateContract` per contract).
- Viability = reachable ∧ not breaching the reserve floor ∧ **score > 0**.
  Zero-weight task kinds and non-positive-profit contracts are therefore never
  assigned. Ties: contract must strictly beat both others; scout beats mining
  strictly and contracts on ties. **Exception (meta#193):** a hand-accepted
  contract (`operator_accepted`) is viable whatever its score and wins over
  mining, scouting and unflagged contracts, while `contract.taskWeight` > 0 and the
  floor allows it.
- The reserve-floor cost estimate for a contract is
  `totalPayment − expectedProfit` (procurement + travel over every trip, not broken
  out on the record; a row evaluated before meta#465 holds one trip).
- **Every floor is judged on `floorCredits`** (meta#198, `scoring.ts`): the copy's balance minus the spend already
  committed to assigned contracts that have not bought yet (`ContractRepo.committedSpend(fleet)`, `fleet: readonly
  ShipSnapshot[]`): every `assigned` row whose ship's task is in any phase before `CONTRACT_FULFILL`, reserving the
  estimate times `max(0, owed - held) / units_required` (`committedContractSpend`), where owed is
  `contract.units_required - ship_task.units_delivered` and held is the contract good in that ship's snapshot cargo,
  capped at owed (bought, so already out of the balance). So a multi-trip contract keeps its later trips reserved while
  trip 1 travels and delivers, and goods aboard never count twice. `units_required` is the row's current value, which
  only falls from the units the estimate was made for, so the share never under-reserves. Only rows of ships in the
  `fleet` the caller passes count (a ship missing from it reserves nothing): the scheduler passes the tick's copy fleet (every ship
  of the `getShips` list), Evaluate the copy's ships, the Contracts
  read the whole copy fleet (`getShips`, store-only), with the fuel price (`Planner.fuelPrice`) as the others. Read from our DB per decision, never cached, so the previous
  ship's claim counts. `planner_assignment` keeps `currentCredits` as the copy balance and adds
  `committedCredits`; replay judges the floor on the difference. Mining, contract and scout floors, `assignTarget`,
  `evaluateShip` and the Contracts read's `waiting: reserve-floor` all go through it. Discovery judges more before it
  accepts (meta#465): `credits + advances - committed`, with unworked `accepted` rows in `committed` (see the two
  spend paths). **Known limits:** the fuel and
  refuel spends of mining and scout tasks in flight are not reserved (accepted on meta#198, `shortcut:` in
  `committedSpend`); the snapshots are the tick's, read at its start, and `owed` is read live, so the walk keeps the two in step
  (`noteDelivered` in `scheduler.ts`): a delivery earlier in the same walk saves `units_delivered` at once and takes the
  delivered goods out of its ship's walk snapshot, so `owed - held` stays where it was (a delivery moves no credits); a
  purchase earlier in the walk is not mirrored, so its units stay reserved against the walk's balance, which has not
  paid for them either (both tick-start). Across ticks the copy follows a fleet-service deliver best-effort (2 s, then
  the 60 s reconcile): while a failed update is not reconciled, the next tick's snapshot still shows the delivered goods
  and under-reserves those units until it is. A record with `procurementMarket === null` is unworkable and is
  skipped outright; its `expectedProfit` is `-Infinity`, which Postgres float8
  accepts and `JSON.stringify` turns into `null` inside event detail.
- **The decision record lives in `plannerDecision.ts`.** A mining or `none`
  decision logs the scoring block flat in `detail`; a contract or scout
  decision nests it under `detail.miningDetail`, because a flat `chosen` there
  would name an asteroid field the ship was never sent to. Both layouts are
  written by `decisionDetail()` and read by `readMiningRecord()` — use them
  rather than reaching into `detail` yourself, and don't add a third layout.
  Normalising the two is not available: the rows are the archive replay reads.
- **`isViableCandidate` is the planner's assignability rule, and `replay.ts`
  must apply the same one.** Reachable, doesn't breach the reserve floor, and
  scores above zero. Replay used to spell out only the floor half, so under
  `mine.taskWeight=0` it reported a chosen field for every decision the planner
  had logged as `planner_no_viable_target` — a confidently wrong answer in the
  one tool that exists to check a knob before turning it.
- Scouting staleness for a never-seen market is `stalenessThresholdHours × 10`
  (finite on purpose).
- `scoring.ts` must stay free of I/O and of imports from the rest of `src`.

## Observations and calibration

- `flight_observation` (meta#392) is one row per navigate of the autopilot, built
  in `travelTo` from the answer and the ship copy (no extra call). NULL means not
  said; distance 0 is kept (unlike `measureFlight`); a tank of capacity 0 burns 0.
  `calibrate` does not read it. Its reader is `ObservationRepo.fuelPerDistance`
  (meta#393): fuel over rounded distance (at least 1 per hop) of the rows that
  burnt fuel, in one flight mode, this ship's else every ship's else 1. It reads
  every retained row, so it has no window in `retention.test.ts`.
- `travel_observation` rows are dual-purpose: `(distance, hours)` from a
  flight (`measureFlight` needs `route.departureTime` and both endpoints'
  `x`/`y`, else the flight is silently unmeasured), or `(distance, fuel_credits)`
  from a refuel where `distance` is the **market units bought**, not a distance
  (see `refuelShip`). One market unit is 100 fuel, and in cruise flight one fuel
  is one distance, so `calibrate` multiplies the fuel ratio's denominator by
  `FUEL_PER_MARKET_UNIT` (100, applied on read; stored rows keep market units,
  meta#459). Each calibration reads only the rows that carry its field.
- `dwell_observation` (meta#132) is one row per scout or contract task that went
  from assigned to idle through its own step: task hours and travelled distance.
  The start time is in `DwellTracker` (memory); an entry is opened only after a
  saved assignment of a ship not `IN_TRANSIT`, and dropped on every assignment
  and failed or hand-settled step, and all are cleared on start, stop, a lifecycle
  change, a failed tick and standby, and dropped for a ship missing from the
  fleet read: **a new interruption path must clear or drop
  it too**, or waiting is scored as dock time. `calibrate` reads 500 rows per
  `task_kind` and takes one mean of `max(0, hours − distance/speed)` over both.
  Emptied on a universe reset (after one, speed is the prior again and old
  samples would read 0 h as measured); not pruned.
- A siphon cycle (meta#515) is a row of `mining_observation` too, with
  `work_kind = 'siphon'` and the gas giant as its waypoint. Every reader of the
  mining figures takes `work_kind = 'mining'` only.
- `mining_observation` is written once per completed cycle from the task's
  running tallies (`cycleStartedAt` starts at the first *navigate*, not at
  assignment; `cycleTravelDistance` and `cycleUnitsExtracted` accumulate).
  Overhead is calibrated as `cycleHours − travelDistance/speed`, clamped at 0.
- `calibrate()` reads at most 14 days back, recency-weighted by
  `observation.halfLifeHours`. Travel is capped at 500 rows fleet-wide; mining
  is capped **per waypoint** (`ROW_NUMBER() OVER (PARTITION BY ...)`), because
  a global cap silently erased a rarely-mined field's own history on a busy
  fleet. Rates (speed, fuel) are `weightedRatio` (sum/sum), not means of
  per-sample ratios.
- Per-field revenue is shrunk toward `fleetCreditsPerCycle` by
  `FLEET_PRIOR_WEIGHT` pseudo-observations. Decay alone does not stop a single
  cycle setting a field's estimate outright — a weighted mean over one sample
  is that sample. Changing that constant changes how fast the planner commits
  to a newly-measured field; the tests that pin it seed enough cycles to
  outweigh it deliberately, so re-tune both together.
- Mining overhead (`cycle.overheadHoursPrior`, measured as a residual)
  includes survey, extraction and cooldown. Scout and contract cycles do none
  of those and are charged `transactOverheadHours` instead: measured from
  `dwell_observation`, else `cycle.transactOverheadHoursPrior`. Do not
  reuse the mining figure for a task kind that only docks and transacts.
- A contract's `expectedProfit` and `travel_distance` are the discovering ship's
  baseline, frozen at discovery (the profit depends on prices the decision has
  not re-read). Both count every trip (meta#465, `tripsFor`): at discovery by the
  ship's cargo capacity, at scoring by `contractHold` (capacity less other goods;
  the capacity where those fill it). The goods are priced at one unit price
  (meta#472). **A contract is scored from each ship's own position** (meta#321):
  `Planner.contractScoreOf(record, ship, context)` flies ship -> procurement
  market -> delivery point, and on for each further trip, over the in-memory
  `context.routeWaypoints` with
  `planTrip` (the fuel aboard, a full tank from each refuel point on; travel
  flies by the same function, meta#457; mining and scout targets are judged by
  `routeOut`; in CRUISE with a tank both ask for an exit, `planTripOut`, meta#456), then profit =
  frozen profit - (ship distance - frozen distance) x `fuelCreditsPerUnitDistance`,
  and the cycle time is **re-derived** from the ship's distance under the current
  model, because mining is always scored on the current model and comparing the
  two otherwise drifts. `scoreContracts`, `evaluateShip` (option and current
  score) and the hand-accepted ordering all go through it; it makes no game call.
  `planner_assignment` carries `contractTravelDistance` and `contractExpectedProfit`
  for the chosen ship. **Known limits:** a contract with no route from the ship
  (market or delivery point outside the system's routes, out of fuel range) is
  skipped for that ship, with no fallback fetch, and the Contracts read, which has no
  ship position, cannot show that wait; the reserve floor is judged on the
  discovery route (`contractBreachesReserveFloor(record)`), shared with the
  Contracts read; a row recorded before `travel_distance` (0) keeps its frozen
  score; which ship takes a contract when several could is greedy walk order (meta#198, see "Contract discovery").
- `priorsFromKnobs(knobs)` is the only way priors should be built from knob
  values; `/planner/model` and the planner both go through it.

## Universe reset (meta#352)

`UniverseResetWatcher` is the only thing that empties `market_intel`, `mining_observation`, `travel_observation`, `flight_observation` and `dwell_observation`. Rules it keeps:
- **The HTTP call is outside the transaction**; the transaction is `SELECT ... FOR UPDATE` on the one `universe_reset` row, then (newer date) the five `DELETE`s (not `TRUNCATE`: no ACCESS EXCLUSIVE lock against the planner's reads), the date update and the `universe_reset_dropped` event. Two replicas are safe: the deletes are idempotent.
- **Compared as instants, forward only.** An older date keeps the store (one log line per distinct older date); an equal instant in any RFC 3339 form or as a plain date (midnight UTC) does nothing. `resetDate` missing, null, blank or unparseable, a non-200, a redirect (`redirect: "manual"`), a body over 64 KiB or a 2 s timeout is "unknown": nothing dropped, one WARN per failure streak, one INFO on recovery. Never throws out of the loop.
- **First run (no row): store the date, and drop only if one of the five tables holds a row older than it.** A reset before the first poll is caught only through such a row (known limit, README).
- `createApp` starts it only when given `universeReset: { statusUrl }`; `productionAppOptions(config, deps)` is the one place the real server builds its options, and `productionOptions.test.ts` pins that it carries it. `createTestApp` builds none (no timer, no request to the shared auth stub); tests drive a watcher directly, with their own counting status stub, `forceTick()`, and never `stop()` then `forceTick()`. `start()` runs one poll at once; `firstPoll()` resolves when it ended, and a test awaits it before the next `resetDatabase`.
- Out of its reach: `ship_task`, `contract`, `event_log`, `anomaly`, `knob`, `copy_difference_cursor`. `universe_reset_dropped` is in the digest list.
- **The old tasks end in the scheduler** (meta#634): a drop on a date **seen to change** (never the first run's guess from old rows: a failed, partial or older answer, a restart or a renewed token drop nothing) also sets `universe_reset.tasks_due`, and the next armed or paused tick, before any step, ends every task that is not idle, whatever its kind and in either mode (`dropOldUniverseTasks`, `manualTaskDrop.ts`: `universe_reset_task_dropped`, confirmed cycles ended, trade notes and purchase marks cleared, contract rows left), in one transaction. A contract of such a task is looked at again once agent-service has reconciled after the reset was seen (`seen_at`, `isUnreconciled`): a row still `assigned` with no task and no open note goes back to `accepted` (`universe_reset_contract_freed`, or `_ended` where the copy does not list it; `settleResetContracts`). Ending them in the watcher would let a step in flight save one back. While the flag is set no ship is stepped, and a call that was under way is not saved, observed or counted (`oldTasksDue`, `universe_reset_result_discarded`).

## Market freshness

`market_intel.last_refreshed_at` means "a ship of ours read this market while
docked there and got prices". It is written from
`TickObservations.marketsRefreshed`: the scout's `readMarket` and the mining
`SELL` step (both the sell and the reselect branch). Both read through
`readMarketHere` (meta#460): for a ship at the market whose stored row has no
prices read less than 60 s ago (`readAt`; an answer without prices moves neither,
meta#480) the read is forced (`getFreshMarket`, one game call). A read without
prices refreshes nothing. When a scout is there and gets none,
`marketsUnpriced` holds the market out of scouting for `UNPRICED_HOLD_MS` (1 h,
`MarketIntelRepo.unpricedAt`, in memory), after which it ages from the attempt.
Scouts also skip the markets other ships' scout tasks target (`claimedMarkets`,
meta#458), derived from the stored rows on every decision. `findBuyers` reads
stored rows only (meta#532): a signed-in read of a market no ship is at gets no
prices. Its reads are **not** refreshes;
they only feed `mining_market_selected.detail.marketsChecked`, which is what
`market_stale` uses to define "in active use" (24h lookback, hard-coded).
Both the planner's scout scoring and the `market_stale` check read
`market_intel`; keep it that way or they will disagree again.

## Knobs

- `KNOB_DEFINITIONS` is `as const satisfies readonly KnobDefinition[]`, so
  `KnobName` is a union of the literal names and `KnobRepo.get`/`getValues`
  are typed. `getValues()` throws if any defined knob is missing from the
  table. `set(name: string)` stays stringly typed because it takes API input.
- Adding a knob: add the definition (name, class, default, min ≤ default ≤
  max, description). `migrate()` → `syncKnobDefinitions()` inserts it on boot;
  removing it deletes the row; tightened bounds clamp the stored value.
  `knobClasses.test.ts` asserts every class is represented and bounds are sane.
- Classes are a security boundary, enforced on **both** paths. Reads: the
  `?class=` filter. Writes: `KnobRepo.set(name, value, allowedClasses?)`
  checks the class inside the same row lock as the write and throws
  `KnobClassForbiddenError` (→ 403). The route requires `planner:advise` of
  everyone; then `kindOf(res) === "operator"` passes no restriction and may
  write any class, and every other kind (today: `machine`, the AI supervisor
  on its Clerk M2M token) is restricted to `policy`. Written as "not an
  operator" rather than "is a machine" so an unexpected kind fails toward the
  narrower set. Key on the center's `kind`, never on the `sub` prefix or on
  a header's presence (it used to key on `X-Service-Secret`). A `policy` knob with `operatorOnly` (the `trade.*`
  knobs) is refused to every other kind too and left out of `getByClass`. Never move an
  `alert` or `model` knob to `policy` casually, and never call `set` without
  `allowedClasses` on a path a non-operator can reach.
- A default is a safety decision. `credit.reserveFloor` defaults to a real
  reserve because at `0` the check reserves nothing, and the failure it guards
  is unrecoverable in-game. Changing a default only affects rows that don't
  exist yet: `syncKnobDefinitions` updates `default_value` but preserves
  `value`, since it cannot tell a deliberately-set value from a stale default.
- `resetDatabase()` in tests resets all knobs to defaults **and sets
  `scout.creditsPerRefresh` to 0** unless `{ enableScouting: true }`; a test
  that unexpectedly sees a scout assignment usually forgot this.
- **One snapshot per unit of work**, where the unit is a planner *decision* and
  an anomaly *tick*. Both read the knob table once through `getValues()` and
  pass the values down: `DecisionContext` for the planner,
  `AnomalyScheduler.tick` for the checks — which is why `AnomalyChecker` takes
  a `KnobValues` rather than a `KnobRepo`. Nine separate reads let an
  operator's edits land between two of them, so a tick could judge the fleet
  under one policy and suppress the result under another. A new check takes the
  snapshot as an argument; a `knobs.get()` inside one is a regression, and
  `anomaly.test.ts` fails on it.

  **The fleet tick is one planner snapshot per walk** (meta#198): `Planner.openWalk` reads balance, knobs and
  calibration once and every decision of the walk (replan, steps, shadow previews) scores against it, with the
  committed spend read per decision. What is still outside it: `maybeReplan` and `handleTickFailure` read a knob
  apiece, a sell-market pick reads knobs and calibration itself (`FleetScheduler.sellModel`, meta#393), and contract
  discovery loads its own context.

## Events

`event_log` is append-only and is the audit trail and part of the API. Type names are consumed outside this repo (command-interface,
ai-service); treat them as public. Things that depend on specific types:

| Consumer | Reads |
|---|---|
| `fleetEvents.ts` | **Owns the vocabulary.** Which types mean task progress, a failed action, credits arriving, a balance reading, a market selection, and the operator's stated intent |
| `EventLog` | Turns that vocabulary into the questions callers actually ask (`creditsAt`, `lastLifecycleTransitionAt`, `earningsBetween`, `taskOutcomesBetween`, `marketsPricedSince`). Everything about *which rows mean what* goes here |
| `AnomalyChecker` | Asks `EventLog` (and agent-service's `/earnings`); issues no SQL of its own |
| `plannerDecision.ts` | `planner_assignment`, `planner_shadow_assignment` and the layout of their `detail` |
| `/anomalies/digest` | `NOTABLE_EVENT_TYPES` in `controllers/observability.controller.ts`. The test for inclusion is "would someone be wrong about the fleet without it, and does nothing else say it?" — not "is it an error". Routine per-tick events stay out; a bounded list nobody reads is worse than no list |

**Never write your own `type LIKE …`, and don't query `event_log` to answer a
question about the fleet — ask `EventLog`.** `AnomalyChecker` used to run six of
its own queries against it, reaching past the module that owns the table and
restating the vocabulary in the process; it now issues no SQL at all. One other
module still reads the table directly: `replay.ts` streams decisions
(through `plannerDecision.ts`'s predicate, so the row *selection* is still owned
in one place). A second such reader is a smell.

Both alarms and
the metrics rollup (gone, meta#476) used to spell these questions out separately, and drifted into
agreeing with each other about the wrong thing: they counted errors that every
task kind logs against a denominator of mining events only, so a contract-only
window read as a 100% error rate; and they proved earnings with `mining_sell`
alone, so a fleet earning on contracts read as earning nothing.

Scheduler-level errors are logged as `mining_tick_error` for every task kind —
the name is historical and means "a tick failed", not "a mining tick failed".
Renaming it would strand every historical row, so it stays; what must not
happen again is a *denominator* that reads the name literally.
`mining_tick_error`, `mining_task_failed` and `contract_discovery_error` each
carry a `failureKind` — the verdict above — so a digest can say *why* the fleet
is failing without anyone re-deriving it from a message string. That includes
the `mining_tick_error`s written by the loop's own error callback, which are
most of them during an outage (every fleet read and planner call fails there,
before any task step runs) — though only `mining_task_failed` and
`contract_discovery_error` are in `NOTABLE_EVENT_TYPES`, so the digest sees
those two and the raw event feed carries the rest.

**No error text ever goes into `detail`** (#45) — not raw, not trimmed, not
scrubbed. `String(err)` of an upstream failure is the internal host plus the
upstream's response body; any other error can carry a connection string; and
`GET /autopilot/events` is public. Store `request: logFailure(eventType, err)`
— the public description on the event, the full error in the container log,
once — or `describeFailure(err)` for a second event about a failure already
logged (`repeated_denied_tripped`). The public description is built only from
values we chose (method, path) or that parse as a number or an identifier
(status, SpaceTraders' numeric `error.code`, a Node or SQLSTATE `code`, a class
name). A scrubber was tried first and a review found ten address shapes it let
through; don't go back to one. Since nothing is sliced, nothing can split a
surrogate pair either (Postgres jsonb refuses a lone one, and the failed insert
used to skip the failure count). `publicEventDetail.test.ts` drives five
write sites against upstreams and errors naming internal addresses in every
form, and asserts the public route serves none; the walk's two newer `mining_tick_error` sites (`stepShipIsolated`,
`plannerWalkOf`, meta#198) store the same `logFailure` description and are not driven there.

Rows written before #45 are handled in two places.

**Background scrub.** `LegacyErrorTextScrubber` starts once the server is
listening. It removes `message` from `LEGACY_ERROR_TEXT_TYPES`, and removes any
`request` not matching `PUBLIC_REQUEST_PATTERN` from `repeated_denied` events
and anomalies.
- Production had ~440k such rows in a 372 MB table, on a host with 3 GB of
  disk free and 90 s to pass its health check. So this is **not** in
  `migrate()`, and it uses no new index.
- It walks `event_log` by primary key, 2000 rows per statement with 1 s
  between batches (paced so autovacuum keeps up on a nearly full disk), up to
  the newest id at start, and saves its cursor in `maintenance_progress` after
  each (monotonic upsert).
- A restart resumes from the cursor. A finished walk is recorded and never
  repeated, since every row written after #45 is clean by construction.
- It logs one line at start and one at the end. Errors are logged and retried
  after a minute, never thrown.
- `stop()` returns at once: shutdown never waits on a batch, and the batch in
  flight is one statement that commits or doesn't.

**Read guard.** `legacyErrorTextRemoved` drops the same fields in `EventLog`
and `AnomalyRepo`'s row mappers. This is what makes a slow scrub safe: the
public routes are clean from the first request. It also covers rows the scrub
never saw, such as a restored backup.

If `requestLine` ever grows a new shape, widen `PUBLIC_REQUEST_PATTERN` in the
same change, or the new values are dropped on read. `legacyErrorText.test.ts`
covers the scrubber (batches, resume, stop mid-batch and mid-pause, retry,
idempotence) and the read side.

**Retention (meta#42).** `event_log` is append-only for writers, not forever:
`RetentionScheduler` calls `EventLog.pruneBefore`
and `ObservationRepo.pruneFlightsBefore` once a tick, each in its own `try`
(`flight_observation` has no horizon: every row older than `RETENTION_DAYS` goes,
`pruneFlightsStatement`). For the event log, one `DELETE … WHERE id IN (oldest n before
the horizon)` each (5000 rows). The **horizon** is the older of
now − `RETENTION_DAYS` (30, a constant, not a knob) and the oldest row of the
newest page. The SQL lives in `pruneEventsStatement`
so the test can `EXPLAIN` it: the horizon is read through a scalar sub-select,
never joined, so `occurred_at < (…)` stays an Index Cond
on the existing time index (no new index), and the kept rows are one
`LATERAL max(occurred_at)` probe per type on `event_log_type_occurred_at_idx`. Rules
that keep it from changing any reader's answer:
- `RETENTION_DAYS` is behind the longest window read from the event log. **A new
  reader, or a wider window on an existing one, must stay inside it** —
  `retention.test.ts` lists every window (digest max, anomaly window knob
  maxes, `market_stale`'s 24h, replay's default `--since`)
  and fails when one outgrows it.
- The newest `MAX_EVENT_PAGE` rows are never deleted;
  the controller's list limit is that constant, so a page can never ask for
  more than survives.
- A question with no lower bound in time (`creditsAt`, `lastLifecycleTransitionAt`)
  keeps its row: per type in `LATEST_ROW_KEPT_TYPES`, the newest row older than
  the horizon survives. A new "latest X at or before" question adds its type there.
- Nothing references `event_log` ids across rows (the webhook cursor is
  `anomaly.delivered_at`; the #45 scrub walks `id > cursor`, gaps included), so
  deleting rows strands nothing.
- Shadow or live makes no difference: the prune never consults `AutopilotState`.

Event `detail` must never contain a token or anything token-shaped; `actor`
is the `sub` auth-service reported (`actorOf(res)`) and nothing else — never a
literal role name, never a value the caller supplied. `POST /events` overwrites
any `detail.actor` in the body.

## Inbound auth (decision 21)

- **This service verifies nothing.** `createApp` takes an `ExpressAuth` from
  `@v-m-pioneer-trading/clerk-client`; production builds it with
  `createExpressAuth(config.introspection)`, which POSTs the bearer to
  auth-service (`AUTH_INTROSPECTION_URL`, `AUTH_INTROSPECTION_SECRET`).
  Handlers read identity only through `actorOf(res)` / `kindOf(res)`; there is
  no `res.locals` key. No JWT library, no key, no fallback. Reintroducing a
  local verifier is a regression against decision 10.
- **Every route declares, first handler.** `app` is `secured()`:
  every `GET` declares `ignoreCredentials()` (header never read, center never
  called, so reads survive an auth-service outage), every mutation declares
  one `requireScope(...)`: `SCOPE_FLEET_CONTROL` (arm, pause, abort),
  `SCOPE_PLANNER_ADVISE` (replan, knob writes) or `SCOPE_EVENTS_WRITE`
  (`POST /events`). `fleet:control` satisfies only the first; the operator
  needs the two new scopes added: **ADD `events:write planner:advise` to the operator's existing `public_metadata` scopes** (`fleet:control agent:reset universe:refresh`); do not replace them, or the operator loses the rest. An undeclared route, a declaration in
  second position, or `ignoreCredentials()` on a mutation throws at startup.
  Middleware ahead of the guard (`cors`, `express.json`) is wrapped in
  `passthrough()`; a body `express.json` refuses is held in `res.locals` and raised by the handler `declaring()` puts right
  after the guard (`raiseHeldBodyError`), so a caller with no session is a 401 before any 400 or 413 about its body and an
  authorized caller still gets 400/413 (`introspectionWiring.test.ts` pins that for arm and events; `writeRefusal.test.ts` pins the 401 for every write in `openapi.json`), `cors()` stays first so it terminates preflights, and the
  JSON 404 is `notFound()`, last before the error handler.
- **tsoa routes are declared from a table.** Every route of the service is in `src/controllers/` and is registered through `declaring()` in `auth.ts`, which gives each the declaration its `routePolicy` entry
  names (`"ignore"` or one of the three scope constants). A tsoa route with no entry, an unknown tier or `"ignore"` on a
  mutation refuses startup. `GET .../autopilot/ships`, `GET .../autopilot/ships/:shipSymbol`, its `/hand-control` read and the `POST .../ships/:shipSymbol/manual|autopilot|pin|unpin|cycle` routes are registered only with a fleet scheduler, as is `POST .../planner/replan`; `GET .../planner/evaluation`, `GET .../autopilot/contracts` and `POST .../autopilot/contracts/:c/accept` only with a fleet scheduler too (they need the game clients); `GET .../anomalies/digest` only with anomaly detection (`omit` in `createApp`; the policy entry is still required).
  Every controller route also states its requirement in `openapi.json` (`x-auth`: `public` or the scope), and a test
  holds the two sources equal. `npm run openapi` derives each operation's `security` (`[{clerk:[scope]}]`, none for a public read) from its `x-auth` and takes the `clerk` http-bearer scheme from `tsoa.json`; never use tsoa's `@Security`, which switches on a generated authentication hook (a second auth path, and a process crash without a module). Method names are the operationIds and must stay unique across controllers. Generated code (`src/generated/`, gitignored) is built by `npm run codegen`, which
  `lint`, `test`, `typecheck` and `build` run first. Controllers read body and query themselves (bodies are documented through `tsoa.json`'s spec merge; query parameters are declared `@Query() x?: unknown`): tsoa's typed binding
  would 400 on input this service has always accepted. A `ValidateError` is answered `400 {error:{message}}`. A controller answers its own 4xx by throwing `HttpError` (`controllers/support.ts`), declared with `@Response<ErrorBody>`; its return type is the success body only, so no 2xx response in the spec references `ErrorBody`.
- **Messages are the package's** (`MESSAGES`): `401` `a bearer token is
  required` / `invalid or expired session`, `403` generic without the scope
  name, `503` `the authentication service could not process this request`.
  Take and back (`POST .../ships/:s/manual|autopilot`, meta#191), the press (`.../cycle`, meta#484), pin and unpin (`.../pin|unpin`, meta#192) and the hand accept (`POST .../contracts/:c/accept`, meta#193) answer a `403` of their own to any kind but `operator`: this service's machine token holds `fleet:control` too. The other `403` of our own is `KnobClassForbiddenError`, which is a refusal
  after a valid credential, not the contract's scope `403`.
- **The pin is a release tarball URL** in `package.json`, integrity-hashed in
  the lockfile; it is 2.0.1, and never below 1.1.3: 1.1.2 was the first to read two `Authorization`
  lines as no credential, 1.1.3 the first to refuse a repeated key in the center's answer (a 503, one center call). `introspectionWiring.test.ts` pins that with real
  separate lines on a raw socket; a downgrade to 1.1.1 turns three of them red.

## Database

- `migrate()` is idempotent DDL run on every boot: `CREATE TABLE IF NOT
  EXISTS` plus `ALTER TABLE … ADD COLUMN IF NOT EXISTS` for later columns.
  There is no migration runner and no down migrations. Add columns the same
  way; never rename or drop in place.
- Adding a table: add it to `STATE_TABLES` in
  `src/testSupport/resetDatabase.ts` or tests will leak state between files.
- Numeric columns come back from `pg` as strings for `NUMERIC` and as numbers
  for `DOUBLE PRECISION`; the row mappers `Number(...)` everything to be safe.
- `ship_task.updated_at` is stamped by every `save()` and is what `ship_idle`
  measures from (together with `waiting_until`, and the copy snapshot's `route.arrival` when that is later, whatever status the copy shows: `runShipChecks` takes the snapshot from the anomaly tick's one `getShips` read, so a ship handed back mid-flight, whose travel records no wait, does not page before it lands). `recordFailure()` deliberately
  does not stamp it — see the invariant above. `ship_task.manual` (meta#191) is
  written only by the take/back routes (`takeManualControl`, `returnToAutopilot`);
  `save()` and `recordFailure()` never list it, and back stamps `updated_at`.
  `ship_task.pinned_kind` (meta#192) is the same: only the pin routes write it (`setPin`),
  `save()` and `recordFailure()` never list it, unpin stamps `updated_at`; no CHECK, the route validates.
  `ship_task.cycle_id` (meta#476) is made by `ensureCycle` only, without stamping `updated_at`, and cleared by `save()` of an ended cycle; `cycle_began_at` (meta#492) with it.

## The route of a cycle and the finish report (meta#492)

- **`workLabel.ts` is the one place that names a label and its route** (`X-Work-From`, `-To`, `-Good`): `labelOf(task)`
  and `acceptLabel(contract)`. Mining: field, sell market (none until chosen), no good. Contract and accept: procurement
  market, destination, good. Scout: the system, nothing else. A part is trimmed, and left out when it is then empty or
  not 1 to 64 printable ASCII characters, because agent-service and fleet-service refuse that with a 400. The `switch`
  has no default: a new kind does not compile until it names its route.
- **`ship_task.cycle_began_at` goes with `cycle_id`**: written by `ensureCycle` only when it makes the identity, null
  wherever the identity becomes null. A press that continues a cycle keeps it.
- **A finished cycle is what a routine says** (`TickResult.finished`): a mining run that sold something, **every**
  contract delivery (the last too, never the fulfil, which cannot tell who delivered), a scout routine's end. Abandoned,
  taken, skipped, hand-settled and discarded work is not finished.
- **The report** (`POST /earnings/cycles` on agent-service) is the last thing of `stepShip`, after the save and the
  event, with the task as it was before the step: one try, 2 s (a machine token to be fetched comes on top), a failure
  is one log line (`cycle_report_error`). Nothing stores or repeats it: a lost report only undercounts.
- **Known limit:** between a universe reset and the watcher seeing it, a task still runs on its old route; the game refuses what it sends.

## Upstream services and SpaceTraders facts

- **auth-service `GET /auth/v1/status`** (public, no credential sent): read by `universeReset.ts` for `resetDate` and `nextPredictedReset` (meta#518, kept in memory for the ship proposal). The URL is derived in `configFromEnv` (`statusUrlFrom`) from `AUTH_INTROSPECTION_URL`, whose trailing `/introspect` becomes `/status`; a URL without it refuses startup. Contract: auth-service `src/status.ts` (`resetDate` is optional there).
- Reads come from agent-service's stored copy (`/copy/ships/:s`, `/copy/agent`,
  `/copy/contracts`; no read of ours reaches the game, meta#297) and buy/sell go
  to **agent-service** (`/ships/:s/sell|purchase`); `copyReconcile.ts` is the only
  sender of `POST /copy/reconcile`, from its own 60 s check and never from a
  rejection, error or anomaly; ship movement and mining actions
  go to **fleet-service** (`/ships/:s/orbit|dock|navigate|survey|extract/survey|refuel`,
  `/contracts/:id/deliver`); waypoints go to **navigation-service**, markets to
  **market-service** (`marketServiceUrl`, meta#480).
- **One credential header on every outbound call** (auth-design.md decisions 5/22; actions add the work label, meta#476).
  `Authorization: Bearer <M2M token>` is *this service's own* machine
  token, minted by auth-service, cached by the package's
  `createCentralM2MTokenSource` and fetched inside `gameClients.ts`'s one request function. No
  game credential exists in this service: st-gateway injects it. Nothing is
  threaded through the scheduler, planner or routines for auth — `TaskContext` has
  no token field and `AutopilotState` holds only status and mode. Reintroducing
  either is a regression.
- M2M token source: `resolveM2MTokenSource` in `config.ts` builds the
  package's `createCentralM2MTokenSource` from `AUTH_M2M_TOKEN_URL` and
  `AUTH_M2M_CALLER_SECRET` (both required, refused at startup when missing).
  `CLERK_M2M_SECRET_KEY` and `DEV_M2M_SIGNING_KEY_FILE` are ignored with one
  log line. `fetchStartupToken` runs once before listening: `unknown-caller`
  exits 1 in the entrypoint, anything else logs and continues. Tests use a
  stub `M2MTokenSource` in `createTestApp`; `m2mToken.test.ts` drives the
  real source against a local HTTP center. `createApp` falls back to a token
  no center recognises when `mining` is set without `authTokenSource`; that
  fails safe. Test stub servers don't verify either header.
- A live market read carries `tradeGoods` only when one of our ships is at the
  waypoint. market-service keeps the stored prices and their `readAt` otherwise, so
  stored prices say nothing about "just read" without `readAt`.
- **FUEL is sold where the market row says so** (meta#394, `refuelPoints.ts`): `exchange` or `exports` lists it
  (`imports` means the market buys it). The planner reads stored rows only (`getStoredMarkets`, sent without
  `Authorization` so market-service cannot call the game; no row is no refuel stop, but a possible exit, meta#456; where the
  read fails nothing is planned: `mapOf` throws); contract discovery reads the same
  rows and asks the game only for a marketplace with none, at any age and with no knob (meta#480); a failed
  stored read ends its pass with no live read and no decision. `refuelIfNeeded` lets a failed stored read throw, so a ship does not leave dry; so does travel when a failed read
  leaves no route (`plannedTrip`, `tripOnward`), so an outage is not counted against the target; the scout's
  `readMarket` does not, its market read decides.
- A ship `IN_TRANSIT` flips to `IN_ORBIT` by itself once `route.arrival`
  passes; `travelTo` treats "at destination and not in transit" as arrived and
  resumes a wait from `route.arrival` after a restart.
- **Travel flies the refuel stops** (meta#457, `travelTo`). Each departure works out the next hop again from the fuel
  aboard (`tripOnward`): nothing is stored, so a restart or a re-arm goes on to the same target. One action per tick:
  dock and refuel when the trip needs more than is aboard, else orbit, else navigate to the hop. The market leg of a
  contract passes the delivery point, and the later trips, as onward targets. The stored reads are the system's waypoints and
  the marketplaces' rows (the check before a purchase, `plannedTrip`, reads rows only when the fuel aboard does not do). No stops for tank 0 or a flight mode other than
  CRUISE (`fliesStops`): such a ship flies straight (`straightTrip`, `straightRoute`; meta#490), and still refuels before departure where the trip needs it (`travelTo`, every mode with a tank, meta#545). **One formula per question** (meta#545, `routeCost.ts`): `legFuel(mode, units)` is what a flight burns (charge: `hopFuel(distance)`; price: the distance, or `tripFuel` for a whole trip), `exitInReach(..., mode)` is whether the ship can go on from there. Use them, never a second rule; `tripOf`/`tripOutOf` pick the trip function for a ship. Outside CRUISE the guard before a purchase asks for a way out too. Discovery judges as in CRUISE and records that baseline; a ship in another mode also checks its own trip (`ContractEvaluation.ownMode`, which also names the market to record on an accept) and leaves what it cannot fly unrecorded, passing the tick's one discovery pass to the next idle ship (`onPassedOn`; `Planner.leave`/`hasLeft` keep it from reading again for an hour). `committedSpend` adds the extra fuel of the assigned ship's mode. `travelSeconds` is the game's flight time, for the deadline check at the purchase (cruise stops are not added). The guard runs on a full tank too; no route sets `giveBack` and the scheduler releases the contract at once (`giveContractBack`, outcome `out-of-range`), unless goods are aboard. A contract of several trips plans all loads still to buy (`loadsToBuy`), so a ship may refuel for later
  trips; where the whole sequence has no route, only this trip must (`fallback`). `planTrip` takes the
  shortest legs, and where those run dry, legs that arrive with the most fuel. A flight's wait that ends away from the phase's target keeps the phase (`resolveWaitIfElapsed`), but only
  when the copy knows the flight; if it missed the navigate answer the phase advances, and the step finds after its
  dock that it is elsewhere and goes back to travel (`backToTravel`: purchase, deliver, sell, scout read; only while
  the step has something to do there). The copy's fuel then still reads as before the hop, so where FUEL is sold that
  same tick refuels, however full the tank looks (never tank 0): the refuel answer writes the fuel. A refused refuel
  still goes back. For the scout this is the one place an action, not the interpreter, sets a phase. A target abandoned on
  `rejected` or `internal` failures is held from that ship for an hour (`Planner.holdRefused`, in memory).
- **A refused refuel** (`rejected`, meta#634): a top-up is passed over. A flight goes on where the fuel aboard covers
  the way the work needs, way out included, with no fuel from the refusing market (`afterRefusedRefuel`, by
  `tripOnward`; it orbits and navigates in the same tick): a mining or siphon ship to the field and on to fuel, a scout
  to its stop and on, a contract ship to the seller and the delivery point, a construction ship to the seller, the site
  and on to fuel (`refusedExit`). Goods aboard are delivered wherever that was so before the refusal. Where it does not
  cover, the ship stays docked and asks again once a minute (`refuel_waiting`, `ship_task.refuel_refused_since`/`_at`,
  kept over a restart; not a failure). Refused for ten minutes, it is `RefuelRefused`: the ship goes to the operator
  (`ship_manual_control_taken` `refuel_refused`, event and anomaly `refuel_refused`). A refuel that works, a new task,
  a reset or a take clears the time, and so does ten minutes without an ask (paused). A contract past its deadline and
  a finished site end the task meanwhile. Both times are constants (`taskFsm.ts`). A flight or orbit the game fails
  after a refused refuel counts as any failure, once a minute; one it refuses ends the same way at
  `mine.failureRetryLimit`; the dock in between is no progress
  (`TickResult.keepsFailures`). A purchase stop names its destination to `refuelIfNeeded`, so nothing is bought that
  cannot be flown there; `canReachAndLeave` counts no fuel at the market that refused.
- **A task with an open trade note is not abandoned** (meta#634), whatever its count: the gate books the trade, or
  hands the ship over after `TRADE_UNCLEAR_LIMIT_MS`.
- **Only targets the ship can leave** (meta#456, `routeCost.ts`): `routeOut` (one target, a direct search over the
  last stop, because every idle ship asks it for every target on every tick) and `planTripOut` (`planTrip` with the
  exit appended). The exit is the nearest refuel point after the last target, else the nearest unread marketplace; its
  flight counts in `fuelNeeded`, not in `distance`. Planner and travel share them, in CRUISE with a tank only. The
  mining field leg and the routine's `goTo` require an exit (`NoWayOutError`, no game call); contract and sell legs
  try the whole sequence with exit, the needed part with exit, the whole alone, the needed part alone. The check
  before a purchase asks none. The known exit is tried first, over a better last stop if need be. Contract discovery
  (it accepts) takes no ship without an exit in reach (`Planner.canGetAway`, the walk's `systems`, cleared once
  discovery has read a market live, a failed read too). A malformed waypoint answer is a no for that ship. Discovery
  asks again on the markets it has in hand (`holdIfStuck`) and accepts nothing through a stuck ship; `canGetAway` then
  says no for an hour while the ship stays put with that fuel, so a stored row that stays missing costs no repeated
  reads. A failed stored read holds such a ship too, before it ends the pass (meta#480).
- **A task may start from any nav state** (meta#191: the operator docks or flies a ship, then hands it back; neither
  the planner nor `stepShip` looks at `nav.status`). Three rules keep that safe: a `SURVEY` or `EXTRACT` step whose
  ship is not in orbit at the field goes back through the travel step (`returnToField`, meta#453); a mining task given to a ship docked
  at its field orbits first (`mining_orbit`; the game's extract docs say the ship must be in orbit, so `travelTo`'s
  "arrived" is not enough there), and `travelTo` returns `null` (no action, no wait) for a ship in transit to
  another waypoint, because a wait would move the phase on at the wrong place. Once it lands, the usual orbit/navigate
  branches send it on. Assumes `nav.waypointSymbol` is the destination while in transit, as the game reports it.
- `navigate` requires `IN_ORBIT` (so `travelTo` orbits first); `sell`,
  `purchase`, `refuel`, `deliver`, a market price read require `DOCKED`.
- Refuel responses may or may not include `transaction.units`/`totalPrice`
  (`units` are market units of 100 fuel each, not fuel);
  absence means no fuel observation, never an error.
- Every upstream call has a 15s timeout (`AbortSignal.timeout`; the one exception is the operator's accept press, 35 s) so a hung
  service can't wedge the one-tick-at-a-time guard forever. A timeout is
  `unavailable`, so it costs the ship a tick and nothing else.

## Testing

- Real Postgres, one shared database, `maxWorkers: 1` in `jest.config.js`.
  Every file calls `resetDatabase(pool)` in `beforeEach`.
- Integration tests spin up three stub `http` servers (agent, fleet, nav) on
  port 0 and a `FakeClock`; the stubs mutate a shared `ship` object so the
  next fleet read (`getShips`, meta#198) reflects the action. Copy an existing file's `beforeEach`
  rather than inventing a new harness.
- `taskFsm.test.ts` (with `scoutEvents.test.ts`, `miningEvents.test.ts` and `contractEvents.test.ts`, which pin every tick of their kind) is the fast path: drives `advance*Task` with a `Proxy`
  fake `GameClients` that rejects any unstubbed call. Prefer it for tick edge
  cases; use the HTTP loop only for scheduler/planner behaviour.
- Cleanup order matters: `afterEach` must `stopBackgroundSchedulers()` (the
  anomaly loop is *not* tied to abort) and `POST /autopilot/abort` (which
  awaits the fleet loop's drain) before closing stubs or truncating.
- **Tests drive every tick; nothing runs on a wall clock.** Both loops —
  fleet and anomaly — are created with an interval long enough never
  to fire, and the test advances them explicitly with
  `app.locals.forceFleetTick()` and `forceAnomalyTick()`. Each forces exactly one tick and awaits it to
  completion, so a `FakeClock` jump can never be straddled by a background tick
  judging a half-arranged window.

  This replaced every `while (Date.now() < deadline)` poll and every
  `setTimeout` sleep in the suite — there are now **zero** of either —
  which were the source of every flake this suite has had: `669b101` (poll and
  tick periods aliasing, so a one-tick phase was invisible), `649d266`
  (`credits_flat` racing a `FakeClock` jump), and a 2026-09-06 recurrence where
  two `taskFsm` assertions failed only in full runs.

  Two rules follow. **Never sleep to let the loop work** — a sleep proves time
  passed, not that anything ticked, so an assertion that "nothing happened"
  passes vacuously. Force the ticks instead. And **never `stop()` a loop and
  then force a tick**: `runOnce()` throws on a stopped loop rather than
  silently not ticking, which is the trap it exists to catch.
- Remaining timing pitfalls: polling for a phase that resolves within a single
  tick (poll for the *next* one instead); reusing a "wait is set" check across
  two consecutive waits (`waitForNewWait`); polling for the first of several
  anomalies when the assertion needs all of them (anomalies persist one at a
  time with a webhook delivery in between).
- Auth is never bypassed in tests. `createTestApp` wires the package's real
  Express adapter to an in-process stub center (`authTokens.ts`): tokens are
  opaque strings the stub knows (`bearer()`, `machineBearer()`,
  `bearerWithoutScope()`, `fleetControlOnlyBearer()`, `bearer({ sub, kind, scopes })`; the operator token (and default `bearer()`) holds the operator's five scopes, the machine token `events:write planner:advise` only), anything else is
  inactive. `introspectionWiring.test.ts` does the same over real HTTP against
  `stubServers.ts`'s center; add a route and it belongs in that file's route
  list.
- `testSupport/flakyPool.ts`'s `makeFlakyPool` proxies a `Pool` to fail exactly one
  matching query, including inside a transaction; reuse it for
  "crash between two writes" cases.
- A new `GameClients` method breaks every fake planner world that has a `MARKETPLACE` fixture until it stubs it.
- A test that builds a second app must abort it, or it keeps the dispatch lock and later tests only stand by.
- A waypoint added to the shared pause harness as `ASTEROID_FIELD` becomes a field the planner mines in the other
  pause suites.
- **A stub that fails a ship action must pick a status that means what the test
  means.** A `500` is `unavailable`, which buys the target a hundred times the
  usual patience, so "this target keeps failing" simulated with one will time
  out rather than reassign — two tests in this suite did exactly that. Use a
  `400` with the game's envelope (`{ error: { message } }`) for a refusal.

## Conventions

- Comments explain *why*, and name the `meta#NN` issue when a behaviour exists
  because of one. Keep them; the CHANGELOG links decisions to issues the same
  way.
- `createApp` takes an options object; add fields there, not positional
  params. `createTestApp` keeps its positional signature for the tests.
- Schedulers take a deps object (`FleetSchedulerDeps`, `AnomalySchedulerDeps`).
- New background work goes on an `IntervalLoop`. New task kinds add a phase
  union to `shipTaskRepo.ts` (and its list in `routine.ts`'s `PHASES`), a `PHASE_AFTER_WAIT` entry per waiting phase, a
  `travelTarget` case (`taskFsm.ts`) per travel phase, an
  `advance*Task`, a `start*Task` and a `*CargoAtStake` beside it, a `case` in
  each of `FleetScheduler.advance`, `cargoAtStake` and `assignTarget`, a
  `resetDatabase` consideration if they need a knob to compete, and a `case` in
  `labelOf` (`workLabel.ts`, which has no default). All three
  switches are exhaustive, but not for the same reason: the first two because
  they return a value, the third because it carries a `never` guard — a `void`
  switch would otherwise let a missing arm fall through and leave the ship
  silently unassigned, replanned every tick with nothing logged. Nothing asks
  for the three functions except this line.
- Update README (human-facing) and this file (implementation) together with
  the code; add a CHANGELOG entry for anything a reviewer of a later PR would
  want explained.

## Agent skills (heinzelwerk)

- **Precedence**: for heinzelwerk team work, these pointers override any other agent-skills block in this file.
- **Issue tracker**: GitHub issues, one tracker for the workspace in V-M-Pioneer-Trading/meta. See `docs/agents/heinzelwerk/issue-tracker.md` before creating, reading, or labelling issues.
- **Triage labels**: the five canonical labels, defined in meta only. See `docs/agents/heinzelwerk/triage-labels.md` before applying any label.
- **Domain docs**: multi-context workspace, one context per repo; map in `../meta/GLOSSARY-MAP.md`. Read `docs/agents/heinzelwerk/domain.md` before exploring code or naming anything.
- **Team rules**: read `docs/agents/heinzelwerk/team.md` before any team task.
- **Out of scope**: see `../meta/docs/agents/heinzelwerk/out-of-scope.md` before proposing or triaging discovered work.
- **Repo map**: see `docs/agents/heinzelwerk/repo-map.md` when locating code.
- **Learnings**: read `../meta/docs/agents/heinzelwerk/learnings.md` before starting any task.
- **Sibling paths** (workspace mode only): `../<repo>/…` above is relative to this repo's main checkout, i.e. the workspace folder. From a task worktree (`.claude/worktrees/<x>`), resolve it as `$(cd "$(git rev-parse --git-common-dir)/../.." && pwd)/<repo>/…`.
