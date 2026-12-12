/**
 * Local order book maintained from Bybit V5 `orderbook.N` messages.
 * v9.9 replaced the whole ladder with each *delta* message, so only the changed
 * levels (including zero-size deletions) were shown. This applies snapshot/delta properly.
 */
export type RawLevel = [string, string];

export interface BookLevel { price: number; size: number; }

export class OrderBook {
  private bids = new Map<string, number>();
  private asks = new Map<string, number>();
  updateId = 0;
  ready = false;

  reset(): void {
    this.bids.clear();
    this.asks.clear();
    this.updateId = 0;
    this.ready = false;
  }

  applySnapshot(b: RawLevel[], a: RawLevel[], u: number): void {
    this.bids.clear();
    this.asks.clear();
    for (const [p, s] of b) if (Number(s) > 0) this.bids.set(p, Number(s));
    for (const [p, s] of a) if (Number(s) > 0) this.asks.set(p, Number(s));
    this.updateId = u;
    this.ready = true;
  }

  applyDelta(b: RawLevel[], a: RawLevel[], u: number): void {
    if (!this.ready) return; // wait for a snapshot
    for (const [p, s] of b) { const v = Number(s); if (v > 0) this.bids.set(p, v); else this.bids.delete(p); }
    for (const [p, s] of a) { const v = Number(s); if (v > 0) this.asks.set(p, v); else this.asks.delete(p); }
    this.updateId = u;
  }

  /** Handle one raw WS message `{ type, data: { b, a, u } }`. */
  apply(msg: { type?: string; data?: { b?: RawLevel[]; a?: RawLevel[]; u?: number } }): void {
    const d = msg.data;
    if (!d) return;
    // Bybit: u === 1 also means "treat as a fresh snapshot" (service restart)
    if (msg.type === 'snapshot' || d.u === 1) this.applySnapshot(d.b ?? [], d.a ?? [], d.u ?? 0);
    else this.applyDelta(d.b ?? [], d.a ?? [], d.u ?? 0);
  }

  /** Replace the whole book with synthetic levels (SIM mode). */
  setSynthetic(bids: BookLevel[], asks: BookLevel[]): void {
    this.bids = new Map(bids.map((l) => [String(l.price), l.size]));
    this.asks = new Map(asks.map((l) => [String(l.price), l.size]));
    this.ready = true;
  }

  topBids(n: number): BookLevel[] {
    return [...this.bids].map(([p, s]) => ({ price: Number(p), size: s })).sort((x, y) => y.price - x.price).slice(0, n);
  }

  topAsks(n: number): BookLevel[] {
    return [...this.asks].map(([p, s]) => ({ price: Number(p), size: s })).sort((x, y) => x.price - y.price).slice(0, n);
  }

  get size(): { bids: number; asks: number } { return { bids: this.bids.size, asks: this.asks.size }; }
}
