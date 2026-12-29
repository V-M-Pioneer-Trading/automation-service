import type { AutopilotMode, AutopilotStatus } from "../autopilotState";
import { handControlVerdict } from "../handControl";

// meta#191: the one rule fleet-service and agent-service refuse an operator's hand action by.
describe("handControlVerdict", () => {
  const statuses: AutopilotStatus[] = ["disarmed", "armed", "paused", "aborted"];
  const modes: (AutopilotMode | null)[] = ["live", "shadow", null];

  // Every combination: locked exactly when live and armed or paused, and the ship is not manual.
  for (const status of statuses) {
    for (const mode of modes) {
      for (const manual of [false, true]) {
        const locked = !manual && mode === "live" && (status === "armed" || status === "paused");
        it(`${status}, ${String(mode)}, manual ${String(manual)} → ${locked ? "refused" : "allowed"}`, () => {
          const verdict = handControlVerdict("SHIP-1", status, mode, manual);
          expect(verdict.allowed).toBe(!locked);
          expect(verdict.reason).toBe(
            locked ? `On autopilot (${status}, live). Take manual control of SHIP-1 first.` : null
          );
        });
      }
    }
  }

  // meta#484: a running confirmed cycle locks as Live does, in whatever mode, also while paused.
  for (const status of statuses) {
    for (const manual of [false, true]) {
      const locked = !manual && (status === "armed" || status === "paused");
      it(`${status}, shadow with a running cycle, manual ${String(manual)} → ${locked ? "refused" : "allowed"}`, () => {
        const verdict = handControlVerdict("SHIP-1", status, "shadow", manual, true);
        expect(verdict.allowed).toBe(!locked);
        expect(verdict.reason).toBe(locked ? `On autopilot (${status}, shadow). Take manual control of SHIP-1 first.` : null);
      });
    }
  }
});
