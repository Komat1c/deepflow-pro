import type { Bar, Level } from '../core/types';
import { clamp, roundTick } from '../core/util';

export const TF_MS: Record<string, number> = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1H': 3_600_000, '4H': 14_400_000 };
export const BYBIT_INTERVAL: Record<string, string> = { '1m': '1', '5m': '5', '15m': '15', '1H': '60', '4H': '240' };
export const BAR_PARAMS: Record<string, string[]> = {
  time: ['1m', '5m', '15m', '1H', '4H'],
  tick: ['50T', '150T', '500T'],
  range: ['10R', '25R', '50R'],
  volume: ['100V', '500V', '2000V']
};

export function createBar(price: number, ts: number, tick: number, cvd: number, deltaReal: boolean): Bar {
  return {
    ts, open: price, high: price, low: price, close: price,
    vol: 0, delta: 0, maxDelta: 0, minDelta: 0,
    cvdOpen: cvd, cvdClose: cvd, cvdHigh: cvd, cvdLow: cvd,
    pocIdx: Math.round(price / tick), pocVol: 0, ticks: 0,
    levels: new Map<number, Level>(),
    deltaReal
  };
}

/** Apply one trade print to a bar. Returns the new running CVD. */
export function applyTrade(bar: Bar, price: number, size: number, isBuy: boolean, tick: number, cvd: number): number {
  bar.high = Math.max(bar.high, price);
  bar.low = Math.min(bar.low, price);
  bar.close = price;
  bar.vol += size;
  bar.ticks++;
  const d = isBuy ? size : -size;
  bar.delta += d;
  bar.maxDelta = Math.max(bar.maxDelta, bar.delta);
  bar.minDelta = Math.min(bar.minDelta, bar.delta);
  const next = cvd + d;
  bar.cvdClose = next;
  bar.cvdHigh = Math.max(bar.cvdHigh, next);
  bar.cvdLow = Math.min(bar.cvdLow, next);
  const tIdx = Math.round(price / tick);
  let lv = bar.levels.get(tIdx);
  if (!lv) { lv = { price, bid: 0, ask: 0 }; bar.levels.set(tIdx, lv); }
  if (isBuy) lv.ask += size; else lv.bid += size;
  const tot = lv.bid + lv.ask;
  if (tot > bar.pocVol) { bar.pocVol = tot; bar.pocIdx = tIdx; }
  return next;
}

/** Bybit kline row: [startTime, open, high, low, close, volume, turnover], newest first. */
export type KlineRow = string[];

/**
 * Convert klines to bars. Footprint levels and delta are ESTIMATED from candle shape
 * (deltaReal = false) because klines contain no aggressor information.
 * With `dropForming`, the still-open candle is removed so analysis never repaints.
 */
export function klinesToBars(rows: KlineRow[], tick: number, tfMs: number, opts: { dropForming: boolean; now?: number } ): { bars: Bar[]; cvd: number } {
  const now = opts.now ?? Date.now();
  const chron = rows.slice().reverse();
  const bars: Bar[] = [];
  let cvd = 0;
  for (const row of chron) {
    const ts = Number(row[0]);
    if (opts.dropForming && ts + tfMs > now) continue;
    const open = roundTick(Number(row[1]), tick);
    const high = roundTick(Number(row[2]), tick);
    const low = roundTick(Number(row[3]), tick);
    const close = roundTick(Number(row[4]), tick);
    const vol = Math.max(0, Number(row[5]) || 0);
    const bar = createBar(open, ts, tick, cvd, false);
    bar.high = Math.max(open, high, close);
    bar.low = Math.min(open, low, close);
    bar.close = close;
    bar.vol = vol;
    const range = Math.max(tick, bar.high - bar.low);
    const bullRatio = clamp(0.5 + ((close - open) / range) * 0.34, 0.16, 0.84);
    const steps = clamp(Math.round(range / tick), 1, 12);
    const stepSize = range / steps;
    let d = 0, maxD = 0, minD = 0;
    for (let s = 0; s <= steps; s++) {
      const p = roundTick(bar.low + s * stepSize, tick);
      const tIdx = Math.round(p / tick);
      const distMid = 1 - Math.abs(s / steps - 0.5) * 1.1;
      const lvlVol = (vol / (steps + 1)) * clamp(distMid + 0.35, 0.3, 1.5);
      const ask = lvlVol * bullRatio, bid = lvlVol * (1 - bullRatio);
      const prev = bar.levels.get(tIdx);
      if (prev) { prev.ask += ask; prev.bid += bid; } else bar.levels.set(tIdx, { price: p, bid, ask });
      const lv = bar.levels.get(tIdx)!;
      if (lv.bid + lv.ask > bar.pocVol) { bar.pocVol = lv.bid + lv.ask; bar.pocIdx = tIdx; }
      d += ask - bid;
      maxD = Math.max(maxD, d);
      minD = Math.min(minD, d);
    }
    bar.delta = d; bar.maxDelta = maxD; bar.minDelta = minD;
    bar.cvdOpen = cvd;
    cvd += d;
    bar.cvdClose = cvd;
    bar.cvdHigh = Math.max(bar.cvdOpen, bar.cvdClose, bar.cvdOpen + maxD);
    bar.cvdLow = Math.min(bar.cvdOpen, bar.cvdClose, bar.cvdOpen + minD);
    bars.push(bar);
  }
  return { bars, cvd };
}

/** Deterministic-enough random walk with real tick-level prints (used in SIM mode). */
export function generateSyntheticBars(startPrice: number, tick: number, tfMs: number, count: number, rnd: () => number = Math.random): { bars: Bar[]; cvd: number; lastPrice: number } {
  const nowAligned = Math.floor(Date.now() / tfMs) * tfMs;
  const startTs = nowAligned - (count - 1) * tfMs;
  const bars: Bar[] = [];
  let p = roundTick(startPrice, tick);
  let trend = (rnd() - 0.48) * 0.3;
  let cvd = 0;
  for (let i = 0; i < count; i++) {
    const bar = createBar(p, startTs + i * tfMs, tick, cvd, true);
    if (i % 13 === 0) trend = (rnd() - 0.48) * 0.5;
    const impulse = i % 17 === 6 ? 1.5 : 1;
    const nTicks = 16 + Math.floor(rnd() * 14);
    for (let t = 0; t < nTicks; t++) {
      const dir = rnd() < 0.5 + trend * 0.35 ? 1 : -1;
      p = Math.max(tick * 10, roundTick(p + dir * tick * (rnd() < 0.28 ? 2 : 1) * impulse, tick));
      const sz = +(0.5 + rnd() * 6 * (rnd() < 0.09 ? 4.5 : 1)).toFixed(2);
      cvd = applyTrade(bar, p, sz, dir > 0, tick, cvd);
    }
    bars.push(bar);
  }
  return { bars, cvd, lastPrice: p };
}

export function serializeBars(bars: Bar[]) {
  return bars.map((b) => ({ ...b, levels: Array.from(b.levels.entries()) }));
}

export function deserializeBars(raw: any[]): Bar[] {
  return raw.map((b) => ({ ...b, deltaReal: !!b.deltaReal, levels: new Map<number, Level>(b.levels || []) }));
}
