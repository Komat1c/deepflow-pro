import type { Level, OHLCBar } from '../core/types';

export function trueRanges(bars: OHLCBar[]): number[] {
  const out = new Array<number>(bars.length);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    out[i] = i === 0
      ? b.high - b.low
      : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close));
  }
  return out;
}

/**
 * Wilder's ATR. For the first `len` bars (warm-up) it returns the running mean of TR
 * so callers always get a usable number.
 */
export function wilderATR(bars: OHLCBar[], len = 14): number[] {
  const tr = trueRanges(bars);
  const out = new Array<number>(bars.length);
  let sum = 0;
  let atr = 0;
  for (let i = 0; i < tr.length; i++) {
    if (i < len) {
      sum += tr[i];
      atr = sum / (i + 1);
    } else {
      atr = (atr * (len - 1) + tr[i]) / len;
    }
    out[i] = atr;
  }
  return out;
}

/** Relative volume of bar `idx` vs the mean of the previous `len` bars. */
export function rvol(bars: OHLCBar[], idx: number, len = 20): number {
  const from = Math.max(0, idx - len);
  let s = 0, n = 0;
  for (let i = from; i < idx; i++) { s += bars[i].vol; n++; }
  if (!n || s <= 0) return 1;
  return bars[idx].vol / (s / n);
}

export interface Band { mid: number; upper: number; lower: number; width: number; }

export function bollingerAt(bars: OHLCBar[], idx: number, len = 20, mult = 2): Band | null {
  if (idx < len - 1) return null;
  let s = 0;
  for (let k = idx - len + 1; k <= idx; k++) s += bars[k].close;
  const mid = s / len;
  let v = 0;
  for (let k = idx - len + 1; k <= idx; k++) v += (bars[k].close - mid) ** 2;
  const sd = Math.sqrt(v / len);
  return { mid, upper: mid + mult * sd, lower: mid - mult * sd, width: mid > 0 ? (4 * sd) / mid : 0 };
}

/** Session VWAP anchored at each UTC midnight. Returns one value per bar. */
export function sessionVWAP(bars: OHLCBar[]): number[] {
  const out = new Array<number>(bars.length);
  let pv = 0, vv = 0, day = -1;
  for (let i = 0; i < bars.length; i++) {
    const d = Math.floor(bars[i].ts / 86_400_000);
    if (d !== day) { day = d; pv = 0; vv = 0; }
    const b = bars[i];
    const w = Math.max(1e-9, b.vol);
    pv += ((b.high + b.low + b.close) / 3) * w;
    vv += w;
    out[i] = pv / vv;
  }
  return out;
}

export interface ValueArea { poc: number; vah: number; val: number; maxVol: number; total: number; }

/** 70% value area around the POC, expanding toward the heavier neighbour. */
export function valueArea(levels: Iterable<Level>, pct = 0.7): ValueArea | null {
  const rows = Array.from(levels, (l) => ({ price: l.price, vol: l.bid + l.ask })).sort((a, b) => a.price - b.price);
  if (!rows.length) return null;
  let total = 0, poc = 0;
  for (let i = 0; i < rows.length; i++) {
    total += rows[i].vol;
    if (rows[i].vol > rows[poc].vol) poc = i;
  }
  let acc = rows[poc].vol, lo = poc, hi = poc;
  const target = total * pct;
  while (acc < target && (lo > 0 || hi < rows.length - 1)) {
    const up = hi < rows.length - 1 ? rows[hi + 1].vol : -1;
    const dn = lo > 0 ? rows[lo - 1].vol : -1;
    if (up >= dn) acc += rows[++hi].vol;
    else acc += rows[--lo].vol;
  }
  return { poc: rows[poc].price, vah: rows[hi].price, val: rows[lo].price, maxVol: rows[poc].vol, total };
}

/** Exponential moving average of closes (seeded with the SMA of the first `len` bars). NaN during warm-up. */
export function emaSeries(bars: OHLCBar[], len: number): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  if (bars.length < len) return out;
  let s = 0;
  for (let i = 0; i < len; i++) s += bars[i].close;
  let e = s / len;
  out[len - 1] = e;
  const k = 2 / (len + 1);
  for (let i = len; i < bars.length; i++) { e = bars[i].close * k + e * (1 - k); out[i] = e; }
  return out;
}

/** Wilder RSI. NaN during warm-up. */
export function rsiSeries(bars: OHLCBar[], len = 14): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  if (bars.length <= len) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= len; i++) {
    const d = bars[i].close - bars[i - 1].close;
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= len; loss /= len;
  out[len] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = len + 1; i < bars.length; i++) {
    const d = bars[i].close - bars[i - 1].close;
    gain = (gain * (len - 1) + Math.max(0, d)) / len;
    loss = (loss * (len - 1) + Math.max(0, -d)) / len;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}
