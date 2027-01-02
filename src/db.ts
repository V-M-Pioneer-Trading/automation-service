import { Pool } from "pg";
import type { KnobClamp } from "./knobs";
import { syncKnobDefinitions } from "./knobs";

/**
 * Every public read queue (readQueue.ts) runs one read at a time; the pool holds all of them at once and still has room for
 * the scheduler, the dispatch lock, the hand-control verdict and the operator's writes (meta#533).
 */
export const MAX_POOL_CONNECTIONS = 20;

/**
 * A connection Postgres drops (a restart, a terminated session) raises an `error` event, which ends the process when
 * nobody listens (meta#424): the pool speaks for an idle one, and the client itself while it is checked out (the
 * dispatch lock, a transaction between two queries). Whoever uses a lost one next gets the failure from its query.
 */
export function createPool(databaseUrl: string): Pool {
  const pool = new Pool({ connectionString: databaseUrl, max: MAX_POOL_CONNECTIONS });
  pool.on("connect", (client) => {
    client.on("error", (err) => {
      console.error("automation-service: database connection lost:", err.message);
    });
  });
  pool.on("error", () => undefined); // an idle client's error, logged by its own listener above
  return pool;
}

/** Idempotent so it can run on every boot; no separate migration runner yet. */
export async function migrate(pool: Pool): Promise<KnobClamp[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS event_log (
      id BIGSERIAL PRIMARY KEY,
      occurred_at TIMESTAMPTZ NOT NULL,
      type TEXT NOT NULL,
      detail JSONB NOT NULL DEFAULT '{}'::jsonb
    )
  `);
  // Matches EventLog.list()'s ORDER BY exactly, and stands ready for meta#10/#11
  // (anomaly detection) querying this table by time window.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS event_log_occurred_at_id_idx ON event_log (occurred_at DESC, id DESC)
  `);
  // Anomaly detection (meta#15) filters by exact event type on every tick,
  // indefinitely — agent_credits_snapshot, mining_market_selected, etc.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS event_log_type_occurred_at_idx ON event_log (type, occurred_at)
  `);

  // One row per ship under autopilot control. Survives restarts (per story 14),
  // so a live re-arm resumes each ship from its persisted phase instead of
  // re-running completed work.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ship_task (
      ship_symbol TEXT PRIMARY KEY,
      phase TEXT NOT NULL,
      waiting_until TIMESTAMPTZ,
      survey JSONB,
      trade_symbol TEXT,
      market_waypoint TEXT,
      updated_at TIMESTAMPTZ NOT NULL
    )
  `);
  // asteroid_waypoint is NULL whenever the ship needs a fresh assignment from the
  // planner (meta#10) — a brand new task, or the moment a cycle completes.
  // failure_count drives reassignment away from a target that keeps erroring.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS asteroid_waypoint TEXT`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0`);
  // Failures that say nothing about the target — an unreachable upstream, a
  // rejected credential — are counted separately, because they are spent
  // against a much longer budget. One counter cannot be spent against two
  // budgets: three ticks of an outage would otherwise leave the next genuine
  // refusal one strike from abandoning a target it had never failed against.
  await pool.query(
    `ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS unrelated_failure_count INTEGER NOT NULL DEFAULT 0`
  );

  // Contract loop (meta#11): a ship's task can be either 'mining' (the existing
  // phases above) or 'contract' (phases in contractTask.ts), sharing the same
  // row/columns rather than a parallel task table — the planner picks whichever
  // wins the credits-per-hour scoring, and both kinds resume identically on restart.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS task_kind TEXT NOT NULL DEFAULT 'mining'`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS contract_id TEXT`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS destination_waypoint TEXT`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS units_delivered INTEGER NOT NULL DEFAULT 0`);

  // Per-cycle accumulators. A mining cycle's revenue and duration can only be
  // known once the cycle ends, and a cycle spans many ticks and a restart — so
  // they're tallied on the task row as the cycle runs, then written to
  // mining_observation and reset when the ship hands itself back to the planner.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS cycle_started_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS cycle_revenue DOUBLE PRECISION NOT NULL DEFAULT 0`);
  await pool.query(
    `ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS cycle_travel_distance DOUBLE PRECISION NOT NULL DEFAULT 0`
  );
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS cycle_units_extracted DOUBLE PRECISION NOT NULL DEFAULT 0`);
  // Per-ship manual control (meta#191): the operator flies this ship by hand,
  // and the autopilot leaves it alone. Only the take/back routes write it;
  // save() and recordFailure() never list it, so a tick cannot clear it.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS manual BOOLEAN NOT NULL DEFAULT false`);
  // Per-ship pin to a kind of work (meta#192): the planner may only assign this
  // kind to the ship. Only the pin/unpin routes write it, as with `manual`. No
  // CHECK: the route validates, and the list of kinds will grow.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS pinned_kind TEXT`);
  // meta#476: the identity of the work under way. An image from before it leaves it on the rows, so roll forward only.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS cycle_id TEXT`);
  // When that identity was made (meta#492): set and cleared with it.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS cycle_began_at TIMESTAMPTZ`);
  // meta#472: what the last purchase paid per unit; NULL until one did.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS paid_unit_price DOUBLE PRECISION`);
  // meta#607: the price paid before the last one, and when this stop's market was read.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS prev_unit_price DOUBLE PRECISION`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS stop_read_at TIMESTAMPTZ`);
  // meta#607: the live reads of this stop's market, counted before each is made; never above 2.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS stop_reads INTEGER`);
  // meta#607: when a price was last seen at this stop: an answered read or purchase. A read only counted is none.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS stop_seen_at TIMESTAMPTZ`);
  // meta#634: since when the market has refused a refuel the ship cannot go on without, and when it last did.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS refuel_refused_since TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS refuel_refused_at TIMESTAMPTZ`);
  // meta#484: a confirmed cycle (confirmedCycles.ts, the only writer). Nothing here says a cycle runs: that is memory.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS confirmed_cycle TEXT`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS confirm_stamp INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS bought_cycle TEXT`);
  // meta#606: the note of a purchase or sale whose outcome is not known yet. Written by tradeNote.ts only.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS trade_note JSONB`);
  // meta#483: what a trading task was given and has done (`TradeTrip`); NULL for every other kind.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS trade JSONB`);
  // One ship per good per buying market. Only rows of the new kind, which an older release never writes.
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS ship_task_one_trade_per_market ON ship_task (trade_symbol, market_waypoint) WHERE task_kind = 'trade'`
  );
  // meta#589: a member of a construction site, and what its cycle still means to bring at what price.
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS construction_site TEXT`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS construction_units INTEGER`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS construction_price DOUBLE PRECISION`);
  await pool.query(`ALTER TABLE ship_task ADD COLUMN IF NOT EXISTS construction_refusals INTEGER NOT NULL DEFAULT 0`);
  // A material not bought again until the site is read after this time (meta#589).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS construction_block (
      waypoint TEXT NOT NULL,
      trade_symbol TEXT NOT NULL,
      refused_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (waypoint, trade_symbol)
    )
  `);

  // The autopilot's lifecycle (owner decision Q29): one row, the last status
  // and mode an operator (or a restart) set. A boot restores it, except that
  // live never survives a restart — see restoredAfterRestart in
  // autopilotLifecycle.ts. The CHECKs keep out a row the restore could
  // misread: mode is present exactly when the autopilot is armed or paused,
  // which is how AutopilotState itself keeps it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS autopilot_state (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      status TEXT NOT NULL CHECK (status IN ('disarmed', 'armed', 'paused', 'aborted')),
      mode TEXT CHECK (mode IN ('live', 'shadow')),
      updated_at TIMESTAMPTZ NOT NULL,
      updated_by TEXT,
      CHECK ((status IN ('armed', 'paused')) = (mode IS NOT NULL))
    )
  `);

  // Knobs: value + class + default + min/max, schema-validated on write.
  // Synced from KNOB_DEFINITIONS below on every boot.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS knob (
      name TEXT PRIMARY KEY,
      value DOUBLE PRECISION NOT NULL,
      default_value DOUBLE PRECISION NOT NULL,
      min_value DOUBLE PRECISION NOT NULL,
      max_value DOUBLE PRECISION NOT NULL
    )
  `);
  // 'policy' is the safe default for a pre-existing row: it's the class the AI
  // may write, so a knob that somehow misses the sync below stays functional
  // rather than silently disappearing from the supervisor's tool list.
  await pool.query(`ALTER TABLE knob ADD COLUMN IF NOT EXISTS knob_class TEXT NOT NULL DEFAULT 'policy'`);
  const knobClamps = await syncKnobDefinitions(pool);

  // `metrics_rollup` (meta#14) is no longer made, read or written (meta#476). A database that has it keeps the table and
  // its rows; dropping it destroys data and is a separate decision.

  // Anomaly detection (meta#15): one row per fired anomaly, persisted before
  // webhook delivery is attempted so a delivery failure never loses the record.
  // dedupe_key groups repeat firings of the same underlying condition so a
  // sustained problem doesn't spam the webhook every tick.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS anomaly (
      id BIGSERIAL PRIMARY KEY,
      type TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      detected_at TIMESTAMPTZ NOT NULL,
      detail JSONB NOT NULL DEFAULT '{}'::jsonb,
      delivered_at TIMESTAMPTZ,
      delivery_attempts INTEGER NOT NULL DEFAULT 0
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS anomaly_dedupe_key_detected_at_idx ON anomaly (dedupe_key, detected_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS anomaly_detected_at_idx ON anomaly (detected_at DESC)
  `);

  // The operator's acknowledgement of one problem of the digest (meta#513, anomalyAcknowledgement.ts): one row per key.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS anomaly_acknowledgement (
      dedupe_key TEXT PRIMARY KEY,
      actor TEXT,
      acknowledged_at TIMESTAMPTZ NOT NULL,
      firing_at TIMESTAMPTZ NOT NULL
    )
  `);

  // Market freshness: one row per marketplace, the last time a ship of ours
  // read its prices while docked there — the only read SpaceTraders answers
  // with trade goods. Read by the planner (scouting value grows with
  // staleness) and by the market_stale anomaly check (see marketIntelRepo.ts).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market_intel (
      waypoint TEXT PRIMARY KEY,
      last_refreshed_at TIMESTAMPTZ NOT NULL
    )
  `);

  // What the fleet has learned by flying. These two tables are what let the
  // planner score on measured values instead of hand-typed constants — see
  // observations.ts. One row per completed mining cycle, one per real flight.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mining_observation (
      id BIGSERIAL PRIMARY KEY,
      ship_symbol TEXT NOT NULL,
      asteroid_waypoint TEXT NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL,
      revenue DOUBLE PRECISION NOT NULL,
      cycle_hours DOUBLE PRECISION NOT NULL,
      travel_distance DOUBLE PRECISION NOT NULL DEFAULT 0,
      units_extracted DOUBLE PRECISION NOT NULL DEFAULT 0
    )
  `);
  // meta#515: a siphon cycle is a row here too. The mining figures read only their own kind.
  await pool.query(`ALTER TABLE mining_observation ADD COLUMN IF NOT EXISTS work_kind TEXT NOT NULL DEFAULT 'mining'`);
  // Calibration always reads "recent observations, newest first" — for one
  // waypoint when scoring a known field, across all of them for the fleet-wide
  // fallback. Both are served by this index.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS mining_observation_waypoint_observed_at_idx
      ON mining_observation (asteroid_waypoint, observed_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS mining_observation_observed_at_idx ON mining_observation (observed_at DESC)
  `);

  // One row per flight the autopilot made (meta#392). Kept apart from travel_observation: that one is calibration's
  // newest-rows read and is never pruned; these rows go after RETENTION_DAYS. NULL means the answer did not say.
  // fuel_consumed is in ship fuel units, as the navigate answer reports it (not market units, which are 100 fuel each).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS flight_observation (
      id BIGSERIAL PRIMARY KEY,
      observed_at TIMESTAMPTZ NOT NULL,
      ship_symbol TEXT NOT NULL,
      frame_symbol TEXT,
      engine_symbol TEXT,
      flight_mode TEXT,
      origin_waypoint TEXT,
      destination_waypoint TEXT NOT NULL,
      distance DOUBLE PRECISION,
      fuel_consumed DOUBLE PRECISION,
      hours DOUBLE PRECISION
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS flight_observation_observed_at_idx ON flight_observation (observed_at)
  `);
  // Two things are learned from moving a ship, and both are recorded here:
  // how long a flight of known distance took (hours), and what a refuel of so
  // many market units cost (fuel_credits, with `distance` holding the market
  // units bought, 100 fuel each). A row carries whichever it
  // observed, so both columns are nullable and each calibration reads only
  // the rows that inform it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS travel_observation (
      id BIGSERIAL PRIMARY KEY,
      observed_at TIMESTAMPTZ NOT NULL,
      distance DOUBLE PRECISION NOT NULL,
      hours DOUBLE PRECISION,
      fuel_credits DOUBLE PRECISION
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS travel_observation_observed_at_idx ON travel_observation (observed_at DESC)
  `);

  // One row per finished scout or contract task (meta#132): calibration's measure of dock time. Apart from
  // mining_observation, so the two figures cannot mix. Emptied on a universe reset like the other measurements.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dwell_observation (
      id BIGSERIAL PRIMARY KEY,
      observed_at TIMESTAMPTZ NOT NULL,
      ship_symbol TEXT NOT NULL,
      task_kind TEXT NOT NULL,
      task_hours DOUBLE PRECISION NOT NULL,
      travel_distance DOUBLE PRECISION NOT NULL
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS dwell_observation_observed_at_idx ON dwell_observation (observed_at DESC)
  `);

  // Contract loop (meta#11): one row per contract this agent has ever seen,
  // recording the deterministic evaluation decision and its inputs so a
  // contract is never re-evaluated (or re-accepted) once decided.
  // v1 simplification: tracks only the contract's first deliverable — see
  // README for contracts with more than one deliverable.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contract (
      contract_id TEXT PRIMARY KEY,
      trade_symbol TEXT NOT NULL,
      destination_waypoint TEXT NOT NULL,
      units_required INTEGER NOT NULL,
      total_payment DOUBLE PRECISION NOT NULL,
      status TEXT NOT NULL,
      expected_profit DOUBLE PRECISION NOT NULL,
      cycle_hours DOUBLE PRECISION NOT NULL,
      procurement_market TEXT,
      evaluated_at TIMESTAMPTZ NOT NULL
    )
  `);
  // The route length the evaluation measured. Kept so the planner can re-derive
  // a contract's cycle time under the *current* calibrated model instead of
  // comparing a figure frozen at discovery against live mining scores.
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS travel_distance DOUBLE PRECISION`);
  // An operator accepted this contract by hand (meta#193): the planner prefers it to mining and scouting whatever its
  // score. An additive column: the previous image ignores it and treats the row like any accepted one.
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS operator_accepted BOOLEAN NOT NULL DEFAULT FALSE`);
  // meta#472: `reserve-floor` for a contract declined for that alone. Rows from before say nothing.
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS decline_reason TEXT`);
  // meta#607. `goods_spent`: every good ever bought for the contract. The other three: prices seen on the spot, and when
  // and at what loss the contract was put off.
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS goods_spent BIGINT NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS seen_prices JSONB`);
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS put_off_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS put_off_loss BIGINT`);
  // The part of the payment still to come once accepted: what the rest of a half-bought contract is judged against.
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS on_fulfilled BIGINT`);
  // Set once `expected_profit` is that of the rest of a half-bought contract: the units still to buy it was judged over.
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS rest_units INTEGER`);
  // meta#463: the newest stored price read behind the last evaluation. NULL (a row from before): judged once more.
  await pool.query(`ALTER TABLE contract ADD COLUMN IF NOT EXISTS prices_read_at TIMESTAMPTZ`);

  // Progress of one-off background maintenance (legacyScrub.ts): where a walk
  // over a large table got to, and when it finished. Lets a restart resume
  // instead of starting over, and a finished job never run again. Deliberately
  // not part of this function's work: migrate() runs before the service
  // listens and must stay fast whatever the table sizes (#45).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS maintenance_progress (
      name TEXT PRIMARY KEY,
      cursor BIGINT NOT NULL DEFAULT 0,
      finished_at TIMESTAMPTZ
    )
  `);

  // Where the anomaly check got to in agent-service's reconcile differences
  // (copyDifferences.ts): one row, so a restart neither loses nor re-raises one.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS copy_difference_cursor (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      last_id BIGINT NOT NULL
    )
  `);

  // The game reset date the universe-reset watcher last saw (universeReset.ts,
  // meta#352): one row, no default, so "nothing stored" is a missing row.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS universe_reset (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      reset_date TIMESTAMPTZ NOT NULL
    )
  `);
  // meta#634: set with a drop, cleared by the scheduler once it has ended the old universe's tasks.
  await pool.query(`ALTER TABLE universe_reset ADD COLUMN IF NOT EXISTS tasks_due BOOLEAN NOT NULL DEFAULT false`);
  // meta#634: when the reset was seen, and the contracts of the tasks it ended, until a later copy says what they are.
  await pool.query(`ALTER TABLE universe_reset ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE universe_reset ADD COLUMN IF NOT EXISTS contracts_due JSONB NOT NULL DEFAULT '[]'`);

  // The one request for a new contract (meta#511, nextContract.ts): one row, whose stamp is the turn every caller
  // takes before asking the game, and what the pause after it is judged by.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contract_request (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      stamp INTEGER NOT NULL,
      asked_at TIMESTAMPTZ NOT NULL,
      outcome TEXT NOT NULL,
      ship_symbol TEXT NOT NULL,
      contract_id TEXT
    )
  `);

  // The one ship order (meta#518, shipOrder.ts): one row, whose stamp is the turn a press takes and rises over every
  // reset. `buying` is committed before the one purchase call.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ship_order (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      stamp INTEGER NOT NULL,
      state TEXT NOT NULL,
      ship_type TEXT NOT NULL,
      yard TEXT NOT NULL,
      shown_price INTEGER NOT NULL,
      buyer TEXT,
      actor TEXT,
      asked_at TIMESTAMPTZ NOT NULL,
      sent_at TIMESTAMPTZ,
      fleet_before TEXT[],
      new_ship TEXT,
      new_price INTEGER,
      reason TEXT
    )
  `);

  // A construction site as a project (meta#588, construction.ts): the operator's number of ships per system, and each
  // supplied count with the times of the site reads that first and last showed it. Both go on a game reset.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS construction_setting (
      system_symbol TEXT PRIMARY KEY,
      ships SMALLINT NOT NULL CHECK (ships BETWEEN 0 AND 5)
    )
  `);
  await pool.query(`ALTER TABLE construction_setting ADD COLUMN IF NOT EXISTS ended_reason TEXT`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS construction_sample (
      waypoint TEXT NOT NULL,
      trade_symbol TEXT NOT NULL,
      fulfilled INTEGER NOT NULL,
      read_at TIMESTAMPTZ NOT NULL,
      seen_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (waypoint, trade_symbol, fulfilled)
    )
  `);

  // Returned rather than logged here: db.ts has no event log and the caller
  // does. See `KnobClamp` for why a silent clamp is worth an audit entry.
  return knobClamps;
}
