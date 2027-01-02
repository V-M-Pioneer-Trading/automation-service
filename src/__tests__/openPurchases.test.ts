/** @file meta#518: what an unanswered purchase may have taken is said in one place, so no kind that spends forgets it. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".ts") && !f.includes("__tests__") && !f.includes("testSupport") && !f.includes("generated"))
  .map((f) => ({ file: f.replaceAll("\\", "/"), text: readFileSync(join(SRC, f), "utf8") }));

it("only the contract repo puts the open purchases together", () => {
  const users = sources.filter((s) => s.file !== "tradeNote.ts" && /\bopenBuySpend\b/.test(s.text)).map((s) => s.file);
  expect(users).toEqual(["contractRepo.ts"]);
});
