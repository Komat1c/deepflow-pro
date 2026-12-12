import type { Bar } from '../core/types';
import { clamp } from '../core/util';

export const AXIS_R = 72;
export const AXIS_B = 22;

/** Maps bars/prices ↔ pixels. Also converts timestamps ↔ fractional bar indices for synced drawings. */
export class Viewport {
  barW = 54;
  rightBarIdx = 90;
  priceTop = 100;
  priceBot = 90;
  autoY = true;
  width = 800;
  height = 600;
  minSpan = 1e-6;

  get plotW() { return Math.max(100, this.width - AXIS_R); }
  get plotH() { return Math.max(100, this.height - AXIS_B); }

  barToX(i: number) { return this.plotW - (this.rightBarIdx - i) * this.barW; }
  xToBar(x: number) { return this.rightBarIdx - (this.plotW - x) / this.barW; }
  private span() { return Math.max(this.minSpan, this.priceTop - this.priceBot); }
  priceToY(p: number) { return ((this.priceTop - p) / this.span()) * this.plotH; }
  yToPrice(y: number) { return this.priceTop - (y / this.plotH) * this.span(); }

  visibleRange(n: number): [number, number] {
    return [clamp(Math.floor(this.xToBar(0)) - 2, 0, Math.max(0, n - 1)), clamp(Math.ceil(this.xToBar(this.plotW)) + 2, 0, Math.max(0, n - 1))];
  }

  fitY(bars: Bar[], tick: number): void {
    if (!bars.length) return;
    const [s, e] = this.visibleRange(bars.length);
    let hi = -Infinity, lo = Infinity;
    for (let i = s; i <= e; i++) { hi = Math.max(hi, bars[i].high); lo = Math.min(lo, bars[i].low); }
    if (!Number.isFinite(hi)) return;
    const pad = Math.max((hi - lo) * 0.14, tick * 8);
    this.priceTop = hi + pad;
    this.priceBot = lo - pad;
  }

  scrollToEnd(n: number) { this.rightBarIdx = n + 1.5; }
  isAtEnd(n: number) { return Math.abs(this.rightBarIdx - (n - 1)) < 6; }
}

export function avgBarMs(bars: Bar[], fallback: number): number {
  if (bars.length >= 2) {
    const avg = (bars[bars.length - 1].ts - bars[0].ts) / (bars.length - 1);
    if (avg > 500) return avg;
  }
  return fallback;
}

export function barIdxToTime(bars: Bar[], idx: number, durMs: number): number {
  if (!bars.length) return Date.now();
  const last = bars.length - 1;
  if (idx <= 0) return bars[0].ts + idx * durMs;
  if (idx >= last) return bars[last].ts + (idx - last) * durMs;
  const i0 = Math.floor(idx);
  return bars[i0].ts + (idx - i0) * (bars[i0 + 1].ts - bars[i0].ts);
}

export function timeToBarIdx(bars: Bar[], ts: number, durMs: number): number {
  if (!bars.length) return 0;
  const last = bars.length - 1;
  if (ts <= bars[0].ts) return (ts - bars[0].ts) / durMs;
  if (ts >= bars[last].ts) return last + (ts - bars[last].ts) / durMs;
  let lo = 0, hi = last;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].ts <= ts) lo = mid; else hi = mid;
  }
  return lo + (ts - bars[lo].ts) / Math.max(1, bars[hi].ts - bars[lo].ts);
}
