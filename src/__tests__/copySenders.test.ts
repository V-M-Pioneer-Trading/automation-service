import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

/**
 * A reconcile spends up to a walk of game requests, so the one thing allowed to
 * start it is the 60 s check (meta#297). A contracts read, an error handler or
 * an anomaly path that sent one would multiply those requests, and no
 * behavioural test can name every path; this one names the code.
 */
const SRC = join(__dirname, "..");

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" || name === "generated" || name === "testSupport" ? [] : sources(path);
    return path.endsWith(".ts") ? [path] : [];
  });

describe("the senders of POST /copy/reconcile", () => {
  const mentioning = (needle: string) =>
    sources(SRC)
      .filter((file) => readFileSync(file, "utf8").includes(needle))
      .map((file) => file.slice(SRC.length + 1).replace(/\\/g, "/"))
      .sort();

  it("is the client method, called from the reconcile clock only", () => {
    expect(mentioning("/copy/reconcile")).toEqual(["gameClients.ts"]);
    expect(mentioning("reconcileCopy")).toEqual(["copyReconcile.ts", "gameClients.ts"]);
  });
});
