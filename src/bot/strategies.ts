/**
 * Strategy evaluation on CLOSED bars. Pure functions: (bars, config) → signal or null.
 */
import type { Dir, OHLCBar, Side } from '../core/types';
import { emaSeries, rsiSeries, wilderATR } from '../engine/indicators';
import { matchesPreset, scoreSymbol, ScanResult } from '../engine/scanner-core';
import { analyzeSMC, DEFAULT_SMC } from '../engine/smc';
import { structureStop } from '../engine/stops';
import type { BotSignal, ClassicStrategy, RuleCondition, RulesStrategy, ScannerStrategy, StopConfig, StrategyConfig } from './types';

export interface MarketInput {
  symbol: string;
  bars: OHLCBar[];          // closed bars, oldest first
  htfBars?: OHLCBar[];
  funding?: number | null;
  oiChgPct?: number | null;
}

const sideOk = (s: StrategyConfig, side: Side) => s.side === 'both' || s.side === side;
const toSide = (d: Dir): Side => (d === 'bull' ? 'long' : 'short');

/** Stop price for a signal. Returns null if no sensible stop exists (signal is skipped). */
export function stopPrice(bars: OHLCBar[], side: Side, cfg: StopConfig): number | null {
  const last = bars[bars.length - 1];
  const atr = wilderATR(bars, 14)[bars.length - 1];
  if (!(atr > 0)) return null;
  if (cfg.mode === 'pct') { const d = (last.close * cfg.value) / 100; return side === 'long' ? last.close - d : last.close + d; }
  if (cfg.mode === 'atr') { const d = atr * cfg.value; return side === 'long' ? last.close - d : last.close + d; }
  const st = structureStop(analyzeSMC(bars, { ...DEFAULT_SMC, swingLen: 12 }), side, last.close, atr);
  if (st) return st.price;
  const d = atr * cfg.value; // no structure in range → ATR fallback
  return side === 'long' ? last.close - d : last.close + d;
}

function makeSignal(s: StrategyConfig, m: MarketInput, side: Side, score: number, reasons: string[]): BotSignal | null {
  const last = m.bars[m.bars.length - 1];
  const stop = stopPrice(m.bars, side, s.stop);
  if (stop === null) return null;
  const risk = Math.abs(last.close - stop);
  if (!(risk > 0)) return null;
  const target = side === 'long' ? last.close + risk * s.rr : last.close - risk * s.rr;
  return { strategyId: s.id, symbol: m.symbol, side, tf: s.tf, barTs: last.ts, ref: last.close, stop, target, score, reasons };
}

function scan(m: MarketInput, s: { tf: string; htf: string }): ScanResult | null {
  return scoreSymbol(m.symbol, m.bars, s.tf, 'live', {
    htfBars: s.htf !== 'off' ? m.htfBars : undefined, htfTf: s.htf !== 'off' ? s.htf : undefined,
    funding: m.funding ?? null, oiChgPct: m.oiChgPct ?? null
  });
}

export function evalScanner(s: ScannerStrategy, m: MarketInput): BotSignal | null {
  const r = scan(m, s);
  if (!r || !r.dir || r.score < s.minScore || r.confluence < s.minConfluence) return null;
  if (s.htfAlignedOnly && s.htf !== 'off' && r.htf?.aligned !== true) return null;
  if (!s.presets.some((p) => matchesPreset(r, p))) return null;
  const side = toSide(r.dir);
  if (!sideOk(s, side)) return null;
  return makeSignal(s, m, side, r.score, [`${r.grade || 'score'} ${r.score}`, ...r.signals.map((x) => x.label)]);
}

/** Does one rule condition pass? Exported for the app's rule-builder preview. */
export function ruleCheck(c: RuleCondition, r: ScanResult, bars: OHLCBar[]): boolean {
  const has = (pred: (k: string, label: string) => boolean) => r.signals.some((x) => x.pts > 0 && (x.dir === 'neutral' || x.dir === r.dir) && pred(x.key, x.label));
  if (c.kind === 'signal') {
    switch (c.key) {
      case 'sweep': return has((k) => k === 'sweep');
      case 'choch': return has((k, l) => k === 'struct' && l.includes('CHoCH'));
      case 'bos': return has((k, l) => k === 'struct' && l.includes('BOS'));
      case 'fvg': return has((k) => k === 'fvg_tap' || k === 'fvg_new');
      case 'ifvg': return has((k) => k === 'ifvg');
      case 'ob': return has((k) => k === 'ob' || k === 'iob');
      case 'discount_premium': return has((k) => k === 'pd');
      case 'absorption': return has((k) => k === 'abs');
      case 'bb_breakout': return has((k) => k === 'bb');
      case 'squeeze': return has((k) => k === 'squeeze');
      case 'funding': return has((k) => k === 'funding');
      case 'oi': return has((k) => k === 'oi');
      case 'htf_aligned': return r.htf?.aligned === true;
    }
  }
  if (c.kind === 'metric') {
    const li = bars.length - 1;
    const v = c.key === 'score' ? r.score
      : c.key === 'rvol' ? r.rvol
      : c.key === 'confluence' ? r.confluence
      : c.key === 'rsi' ? rsiSeries(bars, 14)[li]
      : c.key === 'change_pct' ? r.chgPct
      : (wilderATR(bars, 14)[li] / bars[li].close) * 100;
    if (!Number.isFinite(v)) return false;
    return c.op === '>' ? v > c.value : c.op === '>=' ? v >= c.value : c.op === '<' ? v < c.value : v <= c.value;
  }
  const e = emaSeries(bars, Math.max(2, Math.round(c.len)))[bars.length - 1];
  if (!Number.isFinite(e)) return false;
  return c.key === 'above_ema' ? bars[bars.length - 1].close > e : bars[bars.length - 1].close < e;
}

export function evalRules(s: RulesStrategy, m: MarketInput): BotSignal | null {
  const r = scan(m, s);
  if (!r || !r.dir) return null;
  if (!s.conditions.every((c) => ruleCheck(c, r, m.bars))) return null;
  const side = toSide(r.dir);
  if (!sideOk(s, side)) return null;
  return makeSignal(s, m, side, r.score, [`rules ✓ (${s.conditions.length})`, ...r.signals.map((x) => x.label)]);
}

export function evalClassic(s: ClassicStrategy, m: MarketInput): BotSignal | null {
  const b = m.bars, li = b.length - 1;
  if (b.length < 60) return null;
  const p = s.params;
  let side: Side | null = null;
  const reasons: string[] = [];
  if (s.algo === 'ema_cross') {
    const f = emaSeries(b, p.fast ?? 20), sl = emaSeries(b, p.slow ?? 50);
    const tr = p.trend ? emaSeries(b, p.trend) : null;
    if (tr && Number.isNaN(tr[li])) throw new Error(`need more than ${p.trend} bars for the trend EMA (have ${b.length})`);
    const up = f[li - 1] <= sl[li - 1] && f[li] > sl[li];
    const dn = f[li - 1] >= sl[li - 1] && f[li] < sl[li];
    if (up && (!tr || b[li].close > tr[li])) side = 'long';
    if (dn && (!tr || b[li].close < tr[li])) side = 'short';
    if (side) reasons.push(`EMA ${p.fast ?? 20}/${p.slow ?? 50} ${side === 'long' ? 'bull' : 'bear'} cross`);
  } else if (s.algo === 'donchian_breakout') {
    const len = p.len ?? 20;
    let hi = -Infinity, lo = Infinity;
    for (let i = li - len; i < li; i++) { if (i < 0) continue; hi = Math.max(hi, b[i].high); lo = Math.min(lo, b[i].low); }
    if (b[li].close > hi && b[li - 1].close <= hi) side = 'long';
    else if (b[li].close < lo && b[li - 1].close >= lo) side = 'short';
    if (side) reasons.push(`${len}-bar ${side === 'long' ? 'high' : 'low'} breakout`);
  } else if (s.algo === 'rsi_reversion') {
    const r = rsiSeries(b, p.len ?? 14);
    const tr = p.trend ? emaSeries(b, p.trend) : null;
    if (tr && Number.isNaN(tr[li])) throw new Error(`need more than ${p.trend} bars for the trend EMA (have ${b.length})`);
    const lo = p.lo ?? 30, hi = p.hi ?? 70;
    if (r[li - 1] < lo && r[li] >= lo && (!tr || b[li].close > tr[li])) side = 'long';
    if (r[li - 1] > hi && r[li] <= hi && (!tr || b[li].close < tr[li])) side = 'short';
    if (side) reasons.push(`RSI ${r[li].toFixed(1)} back ${side === 'long' ? `above ${lo}` : `below ${hi}`}`);
  }
  if (!side || !sideOk(s, side)) return null;
  return makeSignal(s, m, side, 0, reasons);
}

export function evaluateStrategy(s: StrategyConfig, m: MarketInput): BotSignal | null {
  if (!s.enabled || m.bars.length < 30) return null;
  switch (s.type) {
    case 'scanner': return evalScanner(s, m);
    case 'rules': return evalRules(s, m);
    case 'classic': return evalClassic(s, m);
  }
}

export const needsHtf = (s: StrategyConfig) => (s.type === 'scanner' || s.type === 'rules') && s.htf !== 'off';
