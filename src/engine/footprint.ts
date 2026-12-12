/**
 * Real footprint history + gap repair.
 *
 * Live trades for the active symbol are aggregated into 1-minute footprints (bid/ask volume per tick)
 * and saved. When a chart is loaded from klines, any bar whose minutes were ALL fully recorded is
 * rebuilt from those footprints, so it shows real delta instead of a candle-shape estimate.
 */
import type { Bar, Level } from '../core/types';

export interface MinuteFootprint {
  key: string;          // `${symbol}|${13-digit minute ts}`
  symbol: string;
  m: number;            // minute start (ms)
  o: number; h: number; l: number; c: number;
  vol: number;
  delta: number;
  maxDelta: number;
  minDelta: number;
  /** [tickIndex, price, bidVol, askVol] */
  levels: [number, number, number, number][];
  /** true only if recording was continuous for the whole minute */
  complete: boolean;
}

export const minuteKey = (symbol: string, m: number) => `${symbol}|${String(m).padStart(13, '0')}`;

/** Aggregates live prints into minute footprints and tells you when a minute is finished. */
export class FootprintRecorder {
  private cur: { m: number; o: number; h: number; l: number; c: number; vol: number; delta: number; maxD: number; minD: number; lv: Map<number, [number, number, number]> } | null = null;
  /** time from which recording has been continuous; null while disconnected */
  coveredSince: number | null = null;

  constructor(public symbol: string, public tick: number, private flushFn: (f: MinuteFootprint) => void) {}

  start(now: number) { this.coveredSince = now; }

  /** stream dropped: the minute in progress can no longer be complete */
  gap(): void {
    this.flush(false);
    this.coveredSince = null;
  }

  onTrade(price: number, size: number, isBuy: boolean, ts: number): void {
    if (this.coveredSince === null) return;
    const m = Math.floor(ts / 60_000) * 60_000;
    if (this.cur && m !== this.cur.m) this.flush(true);
    if (!this.cur) this.cur = { m, o: price, h: price, l: price, c: price, vol: 0, delta: 0, maxD: 0, minD: 0, lv: new Map() };
    const c = this.cur;
    c.h = Math.max(c.h, price); c.l = Math.min(c.l, price); c.c = price;
    c.vol += size;
    c.delta += isBuy ? size : -size;
    c.maxD = Math.max(c.maxD, c.delta); c.minD = Math.min(c.minD, c.delta);
    const k = Math.round(price / this.tick);
    const e = c.lv.get(k) ?? [price, 0, 0];
    if (isBuy) e[2] += size; else e[1] += size;
    c.lv.set(k, e);
  }

  /** call periodically: closes a minute that ended without any newer trade */
  tick_(now: number): void {
    if (this.cur && now >= this.cur.m + 62_000) this.flush(true);
  }

  private flush(endedNormally: boolean): void {
    const c = this.cur;
    if (!c) return;
    this.cur = null;
    const complete = endedNormally && this.coveredSince !== null && this.coveredSince <= c.m;
    this.flushFn({
      key: minuteKey(this.symbol, c.m), symbol: this.symbol, m: c.m,
      o: c.o, h: c.h, l: c.l, c: c.c, vol: c.vol, delta: c.delta, maxDelta: c.maxD, minDelta: c.minD,
      levels: [...c.lv].map(([k, [p, b, a]]) => [k, p, b, a]),
      complete
    });
  }
}

/**
 * Replace estimated bars with real footprints where every minute of the bar was recorded.
 * Minutes with no trades at all count as recorded only if the neighbouring minutes are complete
 * (quiet markets), which we approximate by requiring the first and last minute to be complete.
 * Returns how many bars became real.
 */
export function applyRecordedFootprints(bars: Bar[], minutes: Map<number, MinuteFootprint>, tfMs: number, now = Date.now()): number {
  let upgraded = 0;
  for (const b of bars) {
    if (b.deltaReal) continue;
    if (b.ts + tfMs > now) continue; // forming bar: keep it estimated, live trades will continue it
    const ms: MinuteFootprint[] = [];
    let ok = true;
    for (let m = b.ts; m < b.ts + tfMs; m += 60_000) {
      const f = minutes.get(m);
      if (!f) { if (m === b.ts || m + 60_000 >= b.ts + tfMs) { ok = false; break; } continue; }
      if (!f.complete) { ok = false; break; }
      ms.push(f);
    }
    if (!ok || !ms.length) continue;
    const levels = new Map<number, Level>();
    let delta = 0, maxD = 0, minD = 0, pocIdx = b.pocIdx, pocVol = 0, vol = 0;
    for (const f of ms) {
      maxD = Math.max(maxD, delta + f.maxDelta);
      minD = Math.min(minD, delta + f.minDelta);
      delta += f.delta;
      vol += f.vol;
      for (const [k, price, bid, ask] of f.levels) {
        const lv = levels.get(k) ?? { price, bid: 0, ask: 0 };
        lv.bid += bid; lv.ask += ask;
        levels.set(k, lv);
        if (lv.bid + lv.ask > pocVol) { pocVol = lv.bid + lv.ask; pocIdx = k; }
      }
    }
    b.levels = levels;
    b.delta = delta; b.maxDelta = maxD; b.minDelta = minD;
    b.pocIdx = pocIdx; b.pocVol = pocVol;
    b.vol = Math.max(b.vol, vol);
    b.deltaReal = true;
    upgraded++;
  }
  if (upgraded) recomputeCvd(bars);
  return upgraded;
}

/** Rebuild the CVD chain after bars were replaced or inserted. */
export function recomputeCvd(bars: Bar[], start = 0): number {
  let cvd = start;
  for (const b of bars) {
    b.cvdOpen = cvd;
    b.cvdHigh = cvd + Math.max(0, b.maxDelta, b.delta);
    b.cvdLow = cvd + Math.min(0, b.minDelta, b.delta);
    cvd += b.delta;
    b.cvdClose = cvd;
  }
  return cvd;
}

/**
 * Merge freshly fetched kline bars into the existing series after a disconnect/sleep.
 * Bars newer than our last bar are appended; the overlapping bar keeps our real levels but
 * takes the wider OHLC/volume. Returns the number of bars added.
 */
export function mergeKlineBars(existing: Bar[], fetched: Bar[]): number {
  if (!fetched.length) return 0;
  if (!existing.length) { existing.push(...fetched); return fetched.length; }
  const last = existing[existing.length - 1];
  let added = 0;
  for (const f of fetched) {
    if (f.ts < last.ts) continue;
    if (f.ts === last.ts) {
      last.high = Math.max(last.high, f.high);
      last.low = Math.min(last.low, f.low);
      last.close = f.close;
      if (f.vol > last.vol && !last.deltaReal) last.vol = f.vol;
      continue;
    }
    existing.push(f);
    added++;
  }
  return added;
}

/** Number of whole bars missing between the last bar and `now`. */
export function missingBars(lastTs: number, tfMs: number, now: number): number {
  return Math.max(0, Math.floor((now - lastTs) / tfMs) - 1);
}
