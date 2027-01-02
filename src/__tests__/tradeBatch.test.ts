/** meta#483: the assumed fall of the selling price by our own sales, by hand-worked cases. */

import { expectedRevenue, risePerBatch } from "../tradeBatch";

describe("what a batch of a trade is expected to bring", () => {
  // Batches of 10 at a first price of 100, which each purchase raises by 4 %, sold at a stored price of 1,000.
  // Per case: the price asked before batches 1 to 4, the selling volume, and what each batch brings.
  it.each([
    ["equal volumes", [100, 104, 108.16, 112.4864], 10, [10_000, 9_600, 9_216, 8_847.36]],
    ["half the selling volume", [100, 104, 108.16, 112.4864], 5, [10_000, 9_031.68, 8_323.596288, 7_671.0263390208]],
    ["twice the selling volume", [100, 104, 108.16, 112.4864], 20, [10_000, 10_000, 9_600, 9_600]],
    ["a price that did not rise", [100, 100, 100, 100], 10, [10_000, 10_000, 10_000, 10_000]],
    ["a price that fell: no bonus", [100, 96, 92, 88], 10, [10_000, 10_000, 10_000, 10_000]],
  ])("with %s", (_name, prices, sellVolume, brought) => {
    prices.forEach((price, batches) => {
      const revenue = expectedRevenue(10, batches * 10, sellVolume, 1_000, risePerBatch(price, 100, batches));
      expect(revenue).toBeCloseTo(brought[batches], 6);
    });
  });
});
