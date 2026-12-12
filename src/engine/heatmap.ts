/**
 * Liquidity heatmap: periodic snapshots of resting order-book size per price.
 * Stored in flat typed arrays (ring buffer) so two hours at 1 s resolution stays small.
 */
import type { BookLevel } from './orderbook';

export interface HeatColumn { ts: number; prices: Float64Array; sizes: Float32Array; }

export class LiquidityHeatmap {
  private cols: HeatColumn[] = [];
  private lastTs = 0;

  constructor(public intervalMs = 1000, public maxCols = 7200, public depth = 50) {}

  clear() { this.cols = []; this.lastTs = 0; }
  get length() { return this.cols.length; }

  sample(bids: BookLevel[], asks: BookLevel[], ts: number): boolean {
    if (ts - this.lastTs < this.intervalMs) return false;
    const levels = [...bids.slice(0, this.depth), ...asks.slice(0, this.depth)];
    if (!levels.length) return false;
    const prices = new Float64Array(levels.length);
    const sizes = new Float32Array(levels.length);
    levels.forEach((l, i) => { prices[i] = l.price; sizes[i] = l.size; });
    this.cols.push({ ts, prices, sizes });
    if (this.cols.length > this.maxCols) this.cols.splice(0, this.cols.length - this.maxCols);
    this.lastTs = ts;
    return true;
  }

  /** Columns between t0 and t1, decimated to at most `maxOut` columns. */
  window(t0: number, t1: number, maxOut = 400): HeatColumn[] {
    const out: HeatColumn[] = [];
    let lo = 0, hi = this.cols.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.cols[mid].ts < t0) lo = mid + 1; else hi = mid; }
    let end = lo;
    while (end < this.cols.length && this.cols[end].ts <= t1) end++;
    const n = end - lo;
    const step = Math.max(1, Math.ceil(n / maxOut));
    for (let i = lo; i < end; i += step) out.push(this.cols[i]);
    return out;
  }

  /** Size at the given percentile across columns — used to normalise colour intensity. */
  static percentile(cols: HeatColumn[], p = 0.97): number {
    const all: number[] = [];
    for (const c of cols) for (let i = 0; i < c.sizes.length; i += 2) all.push(c.sizes[i]);
    if (!all.length) return 1;
    all.sort((a, b) => a - b);
    return Math.max(1e-9, all[Math.min(all.length - 1, Math.floor(all.length * p))]);
  }
}
