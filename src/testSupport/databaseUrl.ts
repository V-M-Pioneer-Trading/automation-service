/**
 * The test database URL. `jest.env.js` always sets it; a missing one is a setup bug, so fail loudly.
 *
 * Commits do not wait for the disk (meta#162, meta#468): the suite makes thousands of small ones, and no test depends on
 * surviving a database crash.
 */
export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url === undefined) throw new Error("DATABASE_URL is not set (jest.env.js should have set it)");
  const parsed = new URL(url);
  parsed.searchParams.set("options", "-c synchronous_commit=off");
  return parsed.toString();
}
