import type { ShipSnapshot } from "../gameClients";
import { cannotDo, unableOf } from "../shipCapability";

// meta#320: the rule, alone. The routes' answers are pinned in pinCapability.test.ts and evaluation.test.ts.
const ship = (extra: Partial<ShipSnapshot> = {}): ShipSnapshot => ({
  symbol: "S-1",
  nav: { systemSymbol: "X1", waypointSymbol: "X1-A", status: "DOCKED", route: { arrival: "2026-01-01T00:00:00Z" } },
  cooldown: { expiration: null },
  fuel: { current: 1, capacity: 1 },
  cargo: { units: 0, capacity: 10, inventory: [] },
  ...extra,
});
const mounts = (...symbols: string[]) => ({ mounts: symbols.map((symbol) => ({ symbol })) });

describe("cannotDo", () => {
  it("lets only a ship with a siphon mount siphon, and no ship with unknown mounts (meta#515)", () => {
    expect(cannotDo(ship(mounts("MOUNT_GAS_SIPHON_I")), "siphon")).toBeNull();
    expect(cannotDo(ship(mounts("MOUNT_MINING_LASER_I")), "siphon")).toBe("cannot siphon: no gas siphon");
    expect(cannotDo(ship({}), "siphon")).toBe("cannot siphon: no gas siphon");
  });

  it.each(["I", "II", "III"])("mining: a laser %s and a surveyor is fine", (tier) => {
    expect(cannotDo(ship(mounts(`MOUNT_MINING_LASER_${tier}`, `MOUNT_SURVEYOR_${tier}`)), "mining")).toBeNull();
  });
  it("mining: no mounts, a gas siphon only, or a surveyor only is no mining mount", () => {
    for (const m of [mounts(), mounts("MOUNT_GAS_SIPHON_I"), mounts("MOUNT_SURVEYOR_I")]) expect(cannotDo(ship(m), "mining")).toBe("cannot mine: no mining mount");
  });
  it("mining: a laser without a surveyor is no surveyor mount", () => {
    expect(cannotDo(ship(mounts("MOUNT_MINING_LASER_I")), "mining")).toBe("cannot mine: no surveyor mount");
  });
  it("mining: unknown mounts (absent or null) are capable", () => {
    expect(cannotDo(ship(), "mining")).toBeNull();
    expect(cannotDo(ship({ mounts: null }), "mining")).toBeNull();
  });
  it("contract: only a ship with no cargo hold is refused", () => {
    expect(cannotDo(ship({ cargo: { units: 0, capacity: 0, inventory: [] } }), "contract")).toBe("cannot do contracts: no cargo hold");
    expect(cannotDo(ship(), "contract")).toBeNull();
  });
  it("scout: never refused", () => {
    expect(cannotDo(ship({ mounts: [], cargo: { units: 0, capacity: 0, inventory: [] } }), "scout")).toBeNull();
  });
});

describe("unableOf", () => {
  it("lists every kind the ship cannot do, in kind order, with the pin refusal's phrase", () => {
    expect(unableOf(ship({ mounts: [], cargo: { units: 0, capacity: 0, inventory: [] } }))).toEqual([
      { kind: "mining", reason: "cannot mine: no mining mount" },
      { kind: "contract", reason: "cannot do contracts: no cargo hold" },
    ]);
  });
  it("is empty for a ship that can do all", () => {
    expect(unableOf(ship(mounts("MOUNT_MINING_LASER_I", "MOUNT_SURVEYOR_I")))).toEqual([]);
    expect(unableOf(ship())).toEqual([]);
  });
});
