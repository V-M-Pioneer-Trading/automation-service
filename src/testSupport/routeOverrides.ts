import * as auth from "../auth";
import * as routes from "../generated/routes";
import { createApp, type AppOptions } from "../server";

export interface RouteOverrides {
  /** Replaces the policy table for the tsoa routes. */
  policy?: auth.Policy;
  /** Replaces tsoa's RegisterRoutes; receives the declaring registrar. */
  registerRoutes?: (registrar: auth.Registrar) => void;
}

/**
 * `createApp` with its route table swapped, for tests only: `AppOptions` has no
 * such option. It replaces the module exports server.ts reads while the app is
 * built (CommonJS output) and restores them before returning.
 */
export function createAppWithRoutes(options: AppOptions, { policy, registerRoutes }: RouteOverrides) {
  const replaced = policy === undefined ? undefined : jest.replaceProperty(auth, "routePolicy", policy);
  const spy =
    registerRoutes === undefined
      ? undefined
      : jest.spyOn(routes, "RegisterRoutes").mockImplementation((registrar) => {
          registerRoutes(registrar as unknown as auth.Registrar);
        });
  try {
    return createApp(options);
  } finally {
    replaced?.restore();
    spy?.mockRestore();
  }
}
