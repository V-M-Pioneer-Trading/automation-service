import { EventLog } from "../eventLog";
import { contractOf, Rig } from "../testSupport/pauseHarness";

jest.mock("../gameClients", () => ({
  ...jest.requireActual<object>("../gameClients"),
  createGameClients: () => jest.requireActual<{ delegatingClients: () => unknown }>("../testSupport/pauseHarness").delegatingClients(),
}));

/** meta#197: Pause starts nothing new, and accepting a contract spends. Discovery checks before every accept. */
describe("no contract is accepted after Pause (meta#197)", () => {
  const rig = new Rig();
  beforeAll(() => rig.start());
  afterAll(() => rig.stop());
  beforeEach(() => rig.reset());
  afterEach(async () => {
    jest.restoreAllMocks();
    await rig.close();
  });

  const unseen = async (id: string) => (await rig.pool.query(`SELECT 1 FROM contract WHERE contract_id = $1`, [id])).rowCount === 0;

  it("a pause landing during discovery stops the accept; after Resume the contract is evaluated and accepted", async () => {
    rig.game.offered = [contractOf("C-1")];
    rig.game.clients.getStoredMarkets = () => Promise.resolve([]); // nothing stored, so discovery reads live (meta#480)
    await rig.arm();

    const release = rig.game.hold("getFreshMarket");
    const tick = rig.tick(); // idle: discovery reads the market for its evaluation
    await rig.game.entering("getFreshMarket");
    const pause = rig.pause().then((r) => r); // .then sends it
    await rig.untilStatus("paused");
    release();
    await tick;
    expect((await pause).status).toBe(200);

    expect(rig.game.count("acceptContract")).toBe(0);
    expect(await rig.events("contract_accepted")).toHaveLength(0);
    expect((await rig.pool.query(`SELECT 1 FROM contract WHERE contract_id = 'C-1'`)).rowCount).toBe(0); // still unseen

    await rig.arm();
    await rig.tick();
    expect(rig.game.count("acceptContract")).toBe(1);
    expect(await rig.events("contract_accepted")).toHaveLength(1);
  });

  it("a pause landing during the evaluation event (between the first check and the accept) still stops the accept", async () => {
    rig.game.offered = [contractOf("C-1")];
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called back with the right `this` below
    const original = EventLog.prototype.append;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered = false as boolean; // set from the mock, which the compiler cannot see
    jest.spyOn(EventLog.prototype, "append").mockImplementation(async function (this: EventLog, ...args: Parameters<EventLog["append"]>) {
      if (args[0] === "contract_evaluated" && !entered) {
        entered = true;
        await gate;
      }
      return original.apply(this, args);
    });
    await rig.arm();
    const tick = rig.tick();
    for (let i = 0; i < 1000 && !entered; i++) await new Promise((r) => setTimeout(r, 5));
    expect(entered).toBe(true);
    const pause = rig.pause().then((r) => r);
    await rig.untilStatus("paused");
    release();
    await tick;
    expect((await pause).status).toBe(200);

    expect(rig.game.count("acceptContract")).toBe(0);
    expect(await rig.events("contract_accepted")).toHaveLength(0);
    expect(await unseen("C-1")).toBe(true);
  });

  it("a pause landing during the first accept leaves the second contract unaccepted and unseen", async () => {
    rig.game.offered = [contractOf("C-1"), contractOf("C-2")];
    await rig.arm();
    const release = rig.game.hold("acceptContract");
    const tick = rig.tick();
    await rig.game.entering("acceptContract");
    const pause = rig.pause().then((r) => r);
    await rig.untilStatus("paused");
    release();
    await tick;
    expect((await pause).status).toBe(200);

    expect(rig.game.count("acceptContract")).toBe(1); // the call already sent lands, nothing after it
    expect(await rig.events("contract_accepted")).toHaveLength(1);
    expect(await unseen("C-2")).toBe(true);
  });
});
