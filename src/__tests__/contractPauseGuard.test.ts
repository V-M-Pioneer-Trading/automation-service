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
  afterEach(() => rig.close());

  it("a pause landing during discovery stops the accept; after Resume the contract is evaluated and accepted", async () => {
    rig.game.offered = [contractOf("C-1")];
    await rig.arm();

    const release = rig.game.hold("getMarket");
    const tick = rig.tick(); // idle: discovery reads the market for its evaluation
    await rig.game.entering("getMarket");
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
});
