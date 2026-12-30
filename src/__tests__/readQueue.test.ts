/** @file A shared read of `readQueue.ts` (meta#533): it belongs to every caller that joined it. */
import { ReadQueue } from "../readQueue";

describe("a shared read", () => {
  it.each([0, 1])("goes on when only caller %i of two leaves", async (leaver) => {
    const queue = new ReadQueue("test");
    let finish!: () => void;
    const underWay = queue.run(() => false, () => new Promise<void>((resolve) => (finish = resolve)));
    const left = [false, false];
    const read = jest.fn(() => Promise.resolve("rows"));
    const callers = [0, 1].map((i) => queue.shared(() => left[i], read));
    await new Promise((resolve) => setImmediate(resolve));
    left[leaver] = true;
    finish();
    await underWay;
    expect(await Promise.all(callers)).toEqual(["rows", "rows"]);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
