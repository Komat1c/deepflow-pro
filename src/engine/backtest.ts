/**
 * Historical test of scanner presets: walks closed bars one at a time, scores each bar with the
 * SAME scoring code the live scanner uses, and measures what price did afterwards.
 */
import type { Dir, OHLCBar } from '../core/types';
import { wilderATR } from './indicators';
import { HIT_THRESHOLD, matchesPreset, PresetId, scoreSymbol } from './scanner-core';

export const PRESETS: PresetId[] = ['all', 'smc_reversal', 'of_absorption', 'ifvg_momentum', 'vol_squeeze'];

export interface BtTrade {
  symbol: string; ts: number; dir: Dir; score: number;
  /** signed forward returns in % (positive = moved in the signal's favour) */
  r1: number; r5: number; r20: number;
  mfeAtr: number; maeAtr: number;
  /** +1.5 ATR reached before −1 ATR within the horizon (null = neither) */
  tgtFirst: boolean | null;
}

export interface BtStats {
  preset: PresetId; n: number; winRate: number; avg1: number; avg5: number; avg20: number;
  mfeAtr: number; maeAtr: number; tgtFirstRate: number; resolved: number;
}

export interface BtOptions { tf: string; tfMs: number; minScore: number; window: number; horizon: number; htfBars?: OHLCBar[]; htfTf?: string; htfTfMs?: number; }

export function backtestSymbol(symbol: string, bars: OHLCBar[], o: BtOptions): Record<PresetId, BtTrade[]> {
  const out = Object.fromEntries(PRESETS.map((p) => [p, [] as BtTrade[]])) as Record<PresetId, BtTrade[]>;
  const lastHit: Partial<Record<PresetId, number>> = {};
  const atr = wilderATR(bars, 14);
  const start = Math.min(bars.length, Math.max(60, Math.floor(o.window * 0.6)));
  let hp = 0;
  for (let i = start; i < bars.length - o.horizon; i++) {
    let htf: OHLCBar[] | undefined;
    if (o.htfBars && o.htfTfMs) {
      const cutoff = bars[i].ts + o.tfMs; // only HTF bars that had closed by then
      while (hp < o.htfBars.length && o.htfBars[hp].ts + o.htfTfMs <= cutoff) hp++;
      htf = o.htfBars.slice(Math.max(0, hp - 150), hp);
    }
    const win = bars.slice(Math.max(0, i - o.window + 1), i + 1);
    const r = scoreSymbol(symbol, win, o.tf, 'live', { htfBars: htf, htfTf: o.htfTf });
    if (!r || !r.dir || r.score < Math.max(o.minScore, 1)) continue;
    const entry = bars[i].close;
    const sgn = r.dir === 'bull' ? 1 : -1;
    const ret = (k: number) => ((bars[i + k].close - entry) / entry) * 100 * sgn;
    let mfe = 0, mae = 0, tgt: boolean | null = null;
    const a = atr[i] || 1e-9;
    for (let k = 1; k <= o.horizon; k++) {
      const b = bars[i + k];
      const fav = sgn > 0 ? b.high - entry : entry - b.low;
      const adv = sgn > 0 ? entry - b.low : b.high - entry;
      mfe = Math.max(mfe, fav / a);
      mae = Math.max(mae, adv / a);
      if (tgt === null) {
        if (adv >= a) tgt = false;          // stop first (conservative when both happen in one bar)
        else if (fav >= 1.5 * a) tgt = true;
      }
    }
    const t: BtTrade = { symbol, ts: bars[i].ts, dir: r.dir, score: r.score, r1: ret(1), r5: ret(5), r20: ret(o.horizon), mfeAtr: mfe, maeAtr: mae, tgtFirst: tgt };
    for (const p of PRESETS) {
      if (!matchesPreset(r, p)) continue;
      if (lastHit[p] !== undefined && i - lastHit[p]! <= 3) { lastHit[p] = i; continue; }
      lastHit[p] = i;
      out[p].push(t);
    }
  }
  return out;
}

export function summarize(preset: PresetId, trades: BtTrade[]): BtStats {
  const n = trades.length;
  const avg = (f: (t: BtTrade) => number) => (n ? trades.reduce((s, t) => s + f(t), 0) / n : 0);
  const resolved = trades.filter((t) => t.tgtFirst !== null);
  return {
    preset, n,
    winRate: n ? (trades.filter((t) => t.r20 > 0).length / n) * 100 : 0,
    avg1: avg((t) => t.r1), avg5: avg((t) => t.r5), avg20: avg((t) => t.r20),
    mfeAtr: avg((t) => t.mfeAtr), maeAtr: avg((t) => t.maeAtr),
    tgtFirstRate: resolved.length ? (resolved.filter((t) => t.tgtFirst).length / resolved.length) * 100 : 0,
    resolved: resolved.length
  };
}

export const DEFAULT_BT_MIN = HIT_THRESHOLD;
