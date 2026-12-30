# Repo map: V-M-Pioneer-Trading/automation-service
Verified against bf87ce2 2026-10-29.

## Purpose
- SpaceTraders fleet autopilot: scores mining/contracts/scouting in credits/hour, drives every ship of agent-service's stored copy (one `getShips` per tick, walked in symbol order, meta#198) through resumable task loops, calibrates from observations, raises anomalies. `package.json:4`, `src/scheduler.ts` (`tick`, `stepShip`)
- No game credential here; st-gateway injects it. Own M2M bearer on every outbound call. `src/gameClients.ts:6-11,332-336`

## Layout
- Module map table (owner and dependencies per file): `CLAUDE.md` "## Module map" (CLAUDE.md:26)
- `src/server.ts`: `createApp(options)`, wires collaborators into `app.locals`, mounts the tsoa routes (no inline route), entrypoint boot (`:385-446`)
- `src/controllers/`: tsoa controllers (health, autopilot, events, planner, observability), deps getters in `src/controllers/support.ts`; `src/auth.ts`: scopes, `routePolicy`, `declaring()` registrar; generated routes in the gitignored src/generated directory (`scripts/codegen.cjs`); spec `openapi.json` (`npm run openapi`; `scripts/write-openapi.cjs` derives each operation's `security` from `x-auth`)
- `src/scheduler.ts` (fleet tick), `src/planner.ts`, `src/scoring.ts` (pure), `src/routeCost.ts` (pure), `src/refuelPoints.ts` (where FUEL is sold, meta#394), `src/contractDiscovery.ts`, `src/shipCapability.ts` (pure: the reason a stored ship cannot do a kind of work, or null, meta#320), `src/evaluation.ts` (the evaluation read: what each kind of work is worth to named ships, stored reads only, meta#192)
- Task kinds: `src/taskFsm.ts` (shared pieces); `src/miningTask.ts` and `src/contractTask.ts` (hand-written FSMs); `src/scoutTask.ts`, a routine from `src/builtInRoutines.ts` run by the interpreter `src/routine.ts` (`loadRoutine`, meta#445)
- State: `src/autopilotState.ts` (in-memory), `src/autopilotLifecycle.ts` (arm/pause/abort + restore), `src/dispatchLock.ts`
- Loops on `IntervalLoop` (`src/intervalLoop.ts`): `FleetScheduler` `src/scheduler.ts` (`loop`), `AnomalyScheduler` `src/anomalyScheduler.ts:119`, `MetricsScheduler` `src/metricsScheduler.ts:18`
- Test support: `src/testSupport/` (`resetDatabase.ts`, `fakeClock.ts`, `fakeGameClients.ts`)
- CLI: `npm run replay` re-scores logged decisions, `src/replay.ts`, `package.json:20`

## Entry points and auth
- Express 4, `PORT` default 3003. `src/config.ts:180`
- Health mounted bare and under `/api/automation`; every other route only under `/api/automation/v1`. `src/controllers/health.controller.ts:19,26`, `src/controllers/autopilot.controller.ts:80`, `src/controllers/events.controller.ts:25`, `src/controllers/planner.controller.ts:57`, `src/controllers/observability.controller.ts:98`
- Every route declares auth as first handler: reads `ignoreCredentials()`, mutations `requireScope`. All routes are tsoa routes and get theirs from `routePolicy` through `declaring()`; an undeclared one refuses startup: `src/auth.ts:51-123`, `src/server.ts:282`; `secured()` on the app is the second guard: `src/server.ts:169-172`
- Scopes, one literal per route: `fleet:control` `src/auth.ts:22`; `events:write` `src/auth.ts:28`; `planner:advise` `src/auth.ts:34`
- `POST /autopilot/arm` (body `mode` live|shadow, default live), `/autopilot/pause`, `/autopilot/abort`: `fleet:control`. `src/controllers/autopilot.controller.ts:94-119`, policy `src/auth.ts:55-57`
- `POST /autopilot/ships/:shipSymbol/pin|unpin` (meta#192): `fleet:control` plus operator-only, a hard tie of a ship to one kind of work stored in `ship_task.pinned_kind`; pin refuses (409) a kind the stored ship cannot do, `cannotDo` in `src/shipCapability.ts` (meta#320). `src/controllers/autopilot.controller.ts:184-206`, policy `src/auth.ts:63-64`; `GET /planner/evaluation` is public (`ignore`) since meta#199, like every other GET, and `GET /autopilot/contracts` too (`src/auth.ts:65,73`). `src/controllers/planner.controller.ts:134-150`, policy `src/auth.ts:71`
- `POST /events`: `events:write`, type must start `ai_`, `detail.actor` overwritten with verified sub. `src/controllers/events.controller.ts:34-51`
- `PUT /planner/knobs/:name` (non-operator kind writes policy class only, else 403; triggers replan) `src/controllers/planner.controller.ts:79-111`; `POST /planner/replan` (only if scheduler, omitted at `src/server.ts:278`) `src/controllers/planner.controller.ts:160-167`: `planner:advise`
- Identity only via `actorOf`/`kindOf`. `src/controllers/events.controller.ts:49`, `src/controllers/planner.controller.ts:94`, `src/controllers/autopilot.controller.ts:102`
- Startup: M2M token fetched once; unknown caller exits 1. `src/server.ts:419-424`
- Auth decision: `CLAUDE.md` "## Inbound auth (decision 21)" (CLAUDE.md:589)

## Unauthenticated routes
- `GET /health`, `GET /api/automation/health`. `src/controllers/health.controller.ts:19,26`; `GET /api/automation/heartbeat` (meta#48; not forwarded by CloudFront). `src/controllers/health.controller.ts:43`
- Under `/api/automation/v1`: `GET /planner/evaluation` and `GET /autopilot/contracts` (store reads only, no game call; public since meta#199), `GET /autopilot/status` :61, `/autopilot/events` :99, `/autopilot/ships` :106 (all tasks, `{tasks}` ordered by ship symbol), `/autopilot/ships/:shipSymbol` :113, `/autopilot/ships/:shipSymbol/hand-control` :152 (meta#191; all `src/controllers/autopilot.controller.ts`; the ships reads, the hand-control read and take/back only with a scheduler, omitted at `src/server.ts:294-298`); `/planner/knobs` :56, `/planner/model` :108 (both `src/controllers/planner.controller.ts`); `/metrics/context` :103 (only with metrics), `/anomalies/digest` :119 (only with anomaly detection) (both `src/controllers/observability.controller.ts`, omitted at `src/server.ts:280-281`)
- Prod boot wires mining, metrics, anomaly: all live. `src/server.ts:425-443`
- Unknown paths: JSON 404 via `notFound()`. `src/server.ts:288-292`
- Public through CloudFront `/api/automation/v1/*` and `/api/automation/health`. `mradomsky/infrastructure projects/spacetraders/main.tf`, lines 147-148 (verified 2026-10-29 @ 9fae0a1: `gh api repos/mradomsky/infrastructure/contents/projects/spacetraders/main.tf` → lines 147-148 are those two paths)

## Money paths
- All calls via `callJson`. `src/gameClients.ts:313`
- sell (agent-service) `src/gameClients.ts:532`, called `src/miningTask.ts:258`
- purchase (agent-service) `src/gameClients.ts:544`, called `src/contractTask.ts:113`
- refuel (fleet-service) `src/gameClients.ts:541`, called `src/taskFsm.ts:295` (`refuelShip`; mining and contract through `refuelIfNeeded`, `src/miningTask.ts:276`, `src/contractTask.ts:82`; scout `src/routine.ts:62,66`), only where FUEL is sold
- acceptContract `src/gameClients.ts:471` called `src/contractDiscovery.ts:84` and `src/contractDecisions.ts:294`; deliverContract `src/gameClients.ts:550` called `src/contractTask.ts:149`; fulfillContract `src/gameClients.ts:478` called `src/contractTask.ts:168`; navigate (fuel) `src/gameClients.ts:518` called `src/taskFsm.ts:211`
- Fleet tick runs only when armed or paused. `src/scheduler.ts` (`tick`)
- Shadow scores, never dispatches, and logs `planner_shadow_assignment` only when the kind or target changed (in-memory baseline per ship, reset on arm, stop, lifecycle change). `src/scheduler.ts` (`runShadowCycle`, `shadowDecisionKey`)
- Paused starts nothing new. `src/scheduler.ts` (`stepShip`, the Pause re-check); per-ship read of it (`pauseState`: finishing, waiting, null) derived in `src/pauseState.ts`, never stored
- Guard: knob `credit.reserveFloor` `src/knobs.ts:166`, checked at target choice `src/planner.ts:359,400,486`, `src/scoring.ts:126`
- Guard: advisory lock, one process drives the fleet (key `dispatch:fleet`) `src/dispatchLock.ts`, `src/scheduler.ts` (`DispatchLock`)
- Guard: restart restores live as shadow. `src/autopilotLifecycle.ts:85-94`
- External webhook: anomaly POST (generic JSON or Telegram `sendMessage`, bot token in URL path). `src/webhookDelivery.ts:51,348`; env validated `src/config.ts:151-172`

## Calls and called by
- Calls agent-service, fleet-service, navigation-service. `src/gameClients.ts:360-466`
- Calls auth-service: introspection `src/config.ts:194-197`; M2M token `src/config.ts:56-62,90`
- Called by command-interface `../command-interface/src/api/automationService.ts:14`; ai-service `../ai-service/src/automationServiceClient.ts:83-122` (out of scope)
- auth-service registers it as M2M caller with `fleet:control`. `../auth-service/src/config.ts:33`
- Shared packages by release tarball: clerk-client 2.0.1 `package.json:19`; eslint-config 1.2.0 `package.json:36`

## Persistence
- pg Pool. `src/db.ts:5-7`
- No migration files: `migrate()` is idempotent `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`, runs every boot before listen. `src/db.ts:9-10`, `src/server.ts:410`
- Tables: `event_log` `src/db.ts:12`, `ship_task` :34, `autopilot_state` :93, `knob` :106, `metrics_rollup` :124, `anomaly` :143, `market_intel` :165, `mining_observation` :175, `flight_observation` :201, `travel_observation` :225, `dwell_observation` :240, `contract` :259, `maintenance_progress` :286, `copy_difference_cursor` :296, `universe_reset` :305
- Knob definitions synced on boot, clamps logged `knob_clamped`. `src/db.ts:118`, `src/server.ts:414`

## Build, test, run
- Scripts: build=codegen+tsc, start, dev, codegen, typecheck=codegen+`tsc --noEmit`, openapi, prelint/pretest=codegen, test=jest, lint=`eslint . --max-warnings 0`, replay. `package.json:9-21`
- Docker: `npm ci` + build (codegen needs `tsoa.json` and `scripts/` in the build context), runtime `npm ci --omit=dev`. `Dockerfile:4,8,14`; Node >=24 `package.json:7`
- Local test DB: docker `postgres:16-alpine` on 5433. `CLAUDE.md:11`; `jest.env.js:1-2` defaults to 5433; CI uses 5432 `.github/workflows/container.yml:90`
- Jest `maxWorkers: 1`. `jest.config.js:10`
- Required env: `AUTH_M2M_TOKEN_URL`, `AUTH_M2M_CALLER_SECRET`, `AUTH_INTROSPECTION_URL`, `AUTH_INTROSPECTION_SECRET`, `DATABASE_URL`, `NAVIGATION_SERVICE_URL`, `AGENT_SERVICE_URL`, `FLEET_SERVICE_URL` (`MINING_SHIP_SYMBOL` is no longer read, meta#198). `src/config.ts:56-62,177-185,194-197`
- Optional: `PORT`, `CORS_ALLOWED_ORIGIN`, `ANOMALY_WEBHOOK_URL`/`ANOMALY_WEBHOOK_FORMAT`, `ANOMALY_TELEGRAM_CHAT_ID`, intervals `SCHEDULER_INTERVAL_MS` 5000, `REPLAN_INTERVAL_MS` 300000, `ANOMALY_INTERVAL_MS` 60000, `METRICS_ROLLUP_INTERVAL_MS` 60000 (`src/config.ts:188`). `src/config.ts:186-192`
- No git-ignored env file needed. `./.gitignore:1`

## CI and deploy
- `.github/workflows/container.yml`: triggers pull_request, push main + tags `v*`, workflow_dispatch. `:3-13`
- Job `test` (postgres:16-alpine service, port 5432): `npm ci`, `npm run lint`, "Check openapi.json is up to date", `npm test`. `.github/workflows/container.yml:45-90`
- Job `image` (pull requests only, not a required check): builds linux/arm64, no push. `.github/workflows/container.yml:96-112`
- Job `docker` (needs test; push or dispatch on main): builds linux/arm64, pushes to GHCR. `.github/workflows/container.yml:114-203`
- Deploy only from main tip: AWS role `github-actions-ssm-deploy` `.github/workflows/container.yml:205-210`; SSM send-command `automation-service-bootstrap-i-011b6b82a9072a385` passing `imageTag=sha-${{ github.sha }}` (the host runs the commit this run built; the document declares it since infrastructure#181, so a workflow that sends it before that apply fails the deploy) `.github/workflows/container.yml:243-247`, 90x10s poll `.github/workflows/container.yml:224-256`
- Concurrency group `deploy-<repo>` on main, `cancel-in-progress: false`. `:36-38`
- No audit step in CI. `.github/workflows/container.yml:45-90`

## Patterns
- `createApp` takes an options object; scheduler deps object; background work on `IntervalLoop`. `CLAUDE.md` "## Conventions" (CLAUDE.md:734)
- New task kind checklist. `CLAUDE.md:742-751`
- New table goes into `STATE_TABLES`. `src/testSupport/resetDatabase.ts:16`
- New route: a tsoa controller method with `@Extension("x-auth", …)`, a `routePolicy` entry, then `npm run openapi`; read query and body as `unknown` (a typed binding answers tsoa's own 400); tsoa passes rejections to `next`. `CLAUDE.md:609`, `src/auth.ts:51-74`
- Tests force ticks via `app.locals.force*Tick`, never sleep. `src/server.ts:363-386`, `CLAUDE.md` "## Testing" (:680)

## Traps
- After every deploy nothing spends until the operator re-arms live. `src/autopilotLifecycle.ts:85-94`
- Stub 500 means unavailable (long retry patience); use 400 `{error:{message}}` for refusals. `CLAUDE.md:728-732`
- Metrics and anomaly loops are not stopped by abort; tests call `stopBackgroundSchedulers`. `src/server.ts:352-361`
- Operator `public_metadata`: add `events:write planner:advise`, do not replace. `CLAUDE.md:604`
- Webhook URL holds the bot token: never log it or `String(err)`. `src/webhookDelivery.ts:284-286`
- Shutdown budget 8s; order lifecycle, schedulers, server, pool last. `src/server.ts:52`, `CLAUDE.md:293-304`

## Reference docs
- `./README.md` "Knobs": read when tuning a knob or changing a default or bound (defaults live in src/knobs.ts).
- `./README.md` "The work loops": read when changing mining or contract FSM phases, or the scout routine and its format.
- `./README.md` "Watching for trouble": read when adding or changing an anomaly check.
- `./README.md` "Replaying decisions": read when re-scoring past decisions with `npm run replay`.
