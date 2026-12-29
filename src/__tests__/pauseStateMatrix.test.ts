import type { AutopilotMode, AutopilotStatus } from "../autopilotState";
import { pauseStateOf, type PauseState } from "../pauseState";
import { idleTask, type ShipTask } from "../shipTaskRepo";
import { BELT, OTHER, Rig, SHIP, T0 } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

const row = (fields: Partial<ShipTask> = {}): ShipTask => ({
  ...idleTask({ shipSymbol: SHIP, updatedAt: T0, manual: false } as ShipTask),
  shipSymbol: SHIP,
  updatedAt: T0,
  manual: false,
  ...fields,
});
const busy = (fields: Partial<ShipTask> = {}): ShipTask => row({ taskKind: "mining", phase: "SURVEY", asteroidWaypoint: BELT, ...fields });
const WAIT = new Date(T0.getTime() + 1000);

describe("pauseStateOf (meta#197)", () => {
  const statuses: AutopilotStatus[] = ["disarmed", "armed", "paused", "aborted"];
  const modes: (AutopilotMode | null)[] = ["live", "shadow", null];

  it.each(statuses.filter((s) => s !== "paused"))("is null whenever the status is %s", (status) => {
    for (const mode of modes) {
      for (const task of [row(), busy(), busy({ waitingUntil: WAIT })]) {
        expect(pauseStateOf(task, status, mode)).toBeNull();
      }
    }
  });

  it.each<[string, ShipTask, AutopilotMode | null, PauseState | null]>([
    ["a wait under way, live", busy({ waitingUntil: WAIT }), "live", "finishing"],
    ["a wait already elapsed, live: the tick still has an action to land", busy({ waitingUntil: new Date(T0.getTime() - 1) }), "live", "finishing"],
    ["a task with no wait (in transit, or between steps), live", busy(), "live", "waiting"],
    ["idle, live", row(), "live", "waiting"],
    ["a wait, shadow: shadow never advances a row", busy({ waitingUntil: WAIT }), "shadow", "waiting"],
    ["a wait, mode unknown", busy({ waitingUntil: WAIT }), null, "finishing"],
    ["manual with a wait", busy({ waitingUntil: WAIT, manual: true }), "live", null],
    ["manual, idle", row({ manual: true }), "live", null],
    // meta#198: every non-manual row is driven, so another ship's row reads as its own.
    ["another ship's row with a wait", busy({ waitingUntil: WAIT, shipSymbol: OTHER }), "live", "finishing"],
    ["another ship's idle row", row({ shipSymbol: OTHER }), "shadow", "waiting"],
  ])("paused: %s", (_name, task, mode, expected) => {
    expect(pauseStateOf(task, "paused", mode)).toBe(expected);
  });

  // meta#484: a paused cycle still resolves its wait in shadow.
  it("paused shadow with a running cycle reads as Live does", () => {
    expect(pauseStateOf(busy({ waitingUntil: WAIT }), "paused", "shadow", undefined, true)).toBe("finishing");
    expect(pauseStateOf(busy(), "paused", "shadow", undefined, true)).toBe("waiting");
  });
});

describe("the pause state on the HTTP reads (meta#197)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(() => rig.close());

  const waiting = { taskKind: "mining", phase: "TRAVEL_TO_ASTEROID", asteroidWaypoint: BELT, waitingUntil: new Date(T0.getTime() + 600_000) } as const;

  it("is null while disarmed, armed and after an abort; always present on the wire", async () => {
    await rig.seed(waiting);
    const raw = async () => (await rig.one()).pauseState;
    expect(await raw()).toBeNull(); // disarmed
    await rig.arm();
    expect(await raw()).toBeNull();
    await rig.pause();
    expect(await raw()).toBe("finishing");
    await rig.abort();
    expect(await raw()).toBeNull(); // aborted after paused
    expect(Object.keys(await rig.one())).toContain("pauseState");
  });

  it("paused idle reads waiting", async () => {
    await rig.seed({});
    await rig.arm();
    await rig.pause();
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "waiting" });
  });

  it("paused shadow with a wait reads waiting", async () => {
    await rig.seed(waiting);
    await rig.arm("shadow");
    await rig.pause();
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "waiting" });
  });

  // meta#198 W10: every non-manual row is driven, so another ship's row reads like any other; the read stays a row read
  // (no copy call), so a leftover row of a ship outside the copy reads finishing too (known limit).
  it("manual reads null, another ship's row with a future wait reads finishing like any other, and list equals single", async () => {
    await rig.seed(waiting);
    await rig.seed(waiting, OTHER);
    await rig.arm();
    await rig.pause();
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "finishing", [OTHER]: "finishing" });
    await rig.seedManual(SHIP);
    expect(await rig.pauseStates()).toEqual({ [SHIP]: null, [OTHER]: "finishing" });
  });

  it("take while paused answers manual with null; return while paused answers idle with waiting", async () => {
    await rig.seed(waiting);
    await rig.arm();
    await rig.pause();
    const taken = await rig.take(SHIP);
    expect(taken.status).toBe(200);
    expect((taken.body as { task: { manual: boolean; pauseState: unknown } }).task).toMatchObject({ manual: true, pauseState: null });
    const back = await rig.back(SHIP);
    expect(back.status).toBe(200);
    expect((back.body as { task: { manual: boolean; pauseState: unknown } }).task).toMatchObject({ manual: false, pauseState: "waiting" });
    expect(await rig.pauseStates()).toEqual({ [SHIP]: "waiting" });
  });
});
