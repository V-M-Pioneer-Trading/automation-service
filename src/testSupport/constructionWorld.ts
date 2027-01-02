/**
 * @file A navigation-service stub with one system under construction (meta#588): its stored waypoints, markets and
 * construction site, and the site's one-call refresh. `calls` is every request the service sent.
 */

import { startStub, type Stub } from "./stubServers";

export const SYSTEM = "X1-AB";
export const GATE = "X1-AB-I50";

export interface StubMarket {
  /** Listed goods; a market seen from afar has these and no `tradeGoods`. */
  exports?: string[];
  tradeGoods?: [good: string, purchasePrice: number][];
}

export interface Material {
  tradeSymbol: string;
  required: number;
  fulfilled: number;
}

export const material = (tradeSymbol: string, required: number, fulfilled = 0): Material => ({ tradeSymbol, required, fulfilled });

export const market = (...goods: [string, number][]): StubMarket => ({ exports: goods.map(([g]) => g), tradeGoods: goods });

export class ConstructionWorld {
  /** Null: the system's waypoints are not stored. */
  stored = true;
  underConstruction = true;
  /** Marketplace symbol to its stored row; null is a marketplace never read. */
  markets: Record<string, StubMarket | null> = {};
  site: { isComplete: boolean; readAt: string; materials: Material[] } | null = null;
  /** What the refresh answers; a number is its status. */
  refreshed: Material[] | number = 403;
  private stub!: Stub;

  async start(): Promise<void> {
    this.stub = await startStub((req) => this.answer(req.method, req.url));
  }

  close(): Promise<void> {
    return this.stub.close();
  }

  get url(): string {
    return this.stub.url;
  }

  get calls(): Stub["calls"] {
    return this.stub.calls;
  }

  get refreshes(): Stub["calls"] {
    return this.calls.filter((c) => c.url.endsWith("/construction/refresh"));
  }

  private answer(method: string, url: string): { status: number; body: unknown } {
    if (url === `/systems/${SYSTEM}/waypoints`) {
      if (!this.stored) return { status: 401, body: {} };
      const waypoint = (symbol: string, type: string, traits: string[], extra = {}) => ({ symbol, type, x: 0, y: 0, traits: traits.map((t) => ({ symbol: t })), ...extra });
      return {
        status: 200,
        body: {
          data: [
            waypoint(GATE, "JUMP_GATE", [], { isUnderConstruction: this.underConstruction && this.site?.isComplete !== true }),
            ...Object.keys(this.markets).map((symbol) => waypoint(symbol, "PLANET", ["MARKETPLACE"], { isUnderConstruction: false })),
          ],
        },
      };
    }
    const marketOf = (symbol: string) => {
      const row = this.markets[symbol];
      return {
        symbol,
        exports: (row?.exports ?? []).map((good) => ({ symbol: good })),
        tradeGoods: row?.tradeGoods?.map(([good, purchasePrice]) => ({ symbol: good, purchasePrice, sellPrice: 1 })),
      };
    };
    const found = /^\/waypoints\/([^/?]+)\/market$/.exec(url);
    if (found !== null) return this.markets[found[1]] ? { status: 200, body: marketOf(found[1]) } : { status: 401, body: {} };
    if (url === `/systems/${SYSTEM}/markets`) return { status: 200, body: { systemSymbol: SYSTEM, markets: Object.keys(this.markets).filter((symbol) => this.markets[symbol]).map(marketOf) } };
    if (url === `/waypoints/${GATE}/construction`) return { status: 200, body: { symbol: GATE, site: this.site } };
    if (url === `/waypoints/${GATE}/construction/refresh` && method === "POST") {
      if (this.site?.isComplete === true) return { status: 409, body: { error: { message: "The stored waypoint is not under construction." } } };
      if (typeof this.refreshed === "number") return { status: this.refreshed, body: { error: { message: "missing required scope" } } };
      this.site = { isComplete: false, readAt: new Date().toISOString(), materials: this.refreshed };
      return { status: 200, body: { symbol: GATE, site: this.site } };
    }
    return { status: 404, body: {} };
  }
}
