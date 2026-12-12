/**
 * Scanner scoring. Pure and deterministic so it can run in a Web Worker and be unit-tested.
 *
 * Fixes vs v9.9:
 *  - scores start at 0 (no free baseline points)
 *  - only CLOSED bars are evaluated (caller drops the forming bar) → no repainting
 *  - absorption only counts when bars carry REAL trade delta
 *  - opposing signals reduce the score instead of being ignored
 *
 * v11.1 scale: raw points are mapped onto 0–100 with diminishing returns (so one strong
 * signal scores ~40, a classic sweep + CHoCH + FVG setup ~75–85), plus a bonus when
 * several INDEPENDENT kinds of evidence agree (liquidity, structure, zone, flow).
 */
import type { Dir, OHLCBar } from '../core/types';
import { analyzeSMC, classifySession, SmcOptions, DEFAULT_SMC } from './smc';

export type ScanFlag = 'fvg' | 'ob' | 'sweep' | 'bos' | 'vol';
export type PresetId = 'all' | 'smc_reversal' | 'of_absorption' | 'ifvg_momentum' | 'vol_squeeze';

export interface ScanSignal { key: string; label: string; dir: Dir | 'neutral'; pts: number; flag: ScanFlag; }

export interface ScanResult {
  symbol: string;
  tf: string;
  source: 'live' | 'sim';
  price: number;
  chgPct: number;
  rvol: number;
  /** null when delta is only estimated from klines */
  deltaBias: Dir | null;
  session: string;
  dir: Dir | null;
  score: number;
  /** A+ / A / B / C / '' */
  grade: string;
  /** how many independent evidence groups agree (0–4) */
  confluence: number;
  signals: ScanSignal[];
  flags: Record<ScanFlag, boolean>;
  barTs: number;
  ageBars: number;
  htf: { tf: string; bias: Dir | null; aligned: boolean | null } | null;
  funding: number | null;
  oiChgPct: number | null;
}

export interface ScanExtras {
  htfBars?: OHLCBar[];
  htfTf?: string;
  /** current funding rate as a fraction (0.0001 = 0.01%) */
  funding?: number | null;
  /** open-interest change over the lookback, in % */
  oiChgPct?: number | null;
}

/** Higher-timeframe bias from swing structure (falls back to internal structure). */
export function htfBias(bars: OHLCBar[]): Dir | null {
  if (bars.length < 30) return null;
  const r = analyzeSMC(bars, { ...DEFAULT_SMC, swingLen: 10 });
  const t = r.swingTrend || r.internalTrend;
  return t === 1 ? 'bull' : t === -1 ? 'bear' : null;
}

/** score at which a result counts as a "hit" (grade B or better) */
export const HIT_THRESHOLD = 55;

export type EvidenceGroup = 'liquidity' | 'structure' | 'zone' | 'flow';
const GROUP: Record<string, EvidenceGroup> = {
  sweep: 'liquidity', struct: 'structure',
  fvg_tap: 'zone', fvg_new: 'zone', ifvg: 'zone', ob: 'zone', iob: 'zone', pd: 'zone',
  rvol: 'flow', abs: 'flow', bb: 'flow', squeeze: 'flow', funding: 'flow', oi: 'flow'
};
export const GROUP_LABEL: Record<EvidenceGroup, string> = { liquidity: 'Liquidity', structure: 'Structure', zone: 'Zone', flow: 'Flow' };

export function gradeFor(score: number): string {
  return score >= 85 ? 'A+' : score >= 70 ? 'A' : score >= 55 ? 'B' : score >= 40 ? 'C' : '';
}

/** Diminishing-returns map from raw signal points to 0–100. */
export function scaleRaw(raw: number): number {
  return raw <= 0 ? 0 : 100 * (1 - Math.exp(-raw / 30));
}

export function scoreSymbol(symbol: string, bars: OHLCBar[], tf: string, source: 'live' | 'sim', extras: ScanExtras = {}, smcOpts: Partial<SmcOptions> = {}): ScanResult | null {
  if (bars.length < 30) return null;
  const smc = analyzeSMC(bars, { ...DEFAULT_SMC, swingLen: 12, ...smcOpts });
  const n = bars.length;
  const li = n - 1;
  const last = bars[li];
  const first = bars[Math.max(0, n - 24)];
  const signals: ScanSignal[] = [];
  const add = (s: ScanSignal) => signals.push(s);
  const recent = (idx: number, within: number) => li - idx <= within;

  const tapFvg = [...smc.fvgs].reverse().find((z) => z.startIdx < li - 1 && last.low <= z.top && last.high >= z.bot);
  const freshFvg = [...smc.fvgs].reverse().find((z) => recent(z.startIdx, 2));
  const freshIfvg = [...smc.ifvgs].reverse().find((z) => recent(z.startIdx, 3));
  if (tapFvg) add({ key: 'fvg_tap', label: `FVG Tap${tapFvg.dir === 'bull' ? '+' : '-'}`, dir: tapFvg.dir, pts: 16, flag: 'fvg' });
  else if (freshFvg) add({ key: 'fvg_new', label: `FVG${freshFvg.dir === 'bull' ? '+' : '-'}`, dir: freshFvg.dir, pts: 10, flag: 'fvg' });
  if (freshIfvg) add({ key: 'ifvg', label: `iFVG${freshIfvg.dir === 'bull' ? '+' : '-'}`, dir: freshIfvg.dir, pts: 14, flag: 'fvg' });

  const touches = (z: { top: number; bot: number }) => last.low <= z.top && last.high >= z.bot;
  const swingOB = smc.swingOBs.find(touches);
  const intOB = smc.internalOBs.find(touches);
  if (swingOB) add({ key: 'ob', label: `OB${swingOB.dir === 'bull' ? '+' : '-'}`, dir: swingOB.dir, pts: 18, flag: 'ob' });
  else if (intOB) add({ key: 'iob', label: `iOB${intOB.dir === 'bull' ? '+' : '-'}`, dir: intOB.dir, pts: 12, flag: 'ob' });

  const sweep = [...smc.sweeps].reverse().find((s) => recent(s.idx, 5));
  if (sweep) add({ key: 'sweep', label: `Sweep ${sweep.label}${sweep.dir === 'bull' ? '▲' : '▼'}`, dir: sweep.dir, pts: 16, flag: 'sweep' });

  const st = [...smc.structures].reverse().find((s) => recent(s.idx2, 4));
  if (st) {
    const isChoch = st.tag === 'CHoCH' || st.tag === 'iCHoCH';
    add({ key: 'struct', label: `${st.tag}${st.dir === 'bull' ? '+' : '-'}`, dir: st.dir, pts: isChoch ? 14 : 10, flag: 'bos' });
  }

  if (smc.rvol >= 1.6) add({ key: 'rvol', label: `RVOL ${smc.rvol.toFixed(1)}x`, dir: 'neutral', pts: smc.rvol >= 2.4 ? 12 : 8, flag: 'vol' });
  if (smc.absorption) add({ key: 'abs', label: `Absorb${smc.absorption === 'bull' ? '+' : '-'}`, dir: smc.absorption, pts: 12, flag: 'vol' });
  if (smc.bbBreakout) add({ key: 'bb', label: `BB Brk${smc.bbBreakout === 'bull' ? '+' : '-'}`, dir: smc.bbBreakout, pts: 6, flag: 'vol' });
  if (smc.bbSqueeze) add({ key: 'squeeze', label: 'Squeeze', dir: 'neutral', pts: 6, flag: 'vol' });

  if (smc.trailing && Number.isFinite(smc.trailing.top) && Number.isFinite(smc.trailing.bot) && smc.trailing.top > smc.trailing.bot) {
    const pos = (last.close - smc.trailing.bot) / (smc.trailing.top - smc.trailing.bot);
    if (pos <= 0.3) add({ key: 'pd', label: 'Discount', dir: 'bull', pts: 8, flag: 'ob' });
    else if (pos >= 0.7) add({ key: 'pd', label: 'Premium', dir: 'bear', pts: 8, flag: 'ob' });
  }

  // derivatives context (live data only)
  const funding = extras.funding ?? null;
  if (funding !== null && Math.abs(funding) >= 0.0005) {
    // crowded side pays: very positive funding leans bearish (and vice versa)
    add({ key: 'funding', label: `Fund ${(funding * 100).toFixed(3)}%`, dir: funding > 0 ? 'bear' : 'bull', pts: 6, flag: 'vol' });
  }
  const oi = extras.oiChgPct ?? null;
  const priceChg = first.open > 0 ? (last.close - first.open) / first.open : 0;
  if (oi !== null && oi >= 3) add({ key: 'oi', label: `OI +${oi.toFixed(1)}%`, dir: priceChg > 0 ? 'bull' : priceChg < 0 ? 'bear' : 'neutral', pts: 5, flag: 'vol' });
  else if (oi !== null && oi <= -3) add({ key: 'oi', label: `OI ${oi.toFixed(1)}%`, dir: 'neutral', pts: 0, flag: 'vol' });

  let bull = 0, bear = 0, neutral = 0;
  for (const s of signals) {
    if (s.dir === 'bull') bull += s.pts;
    else if (s.dir === 'bear') bear += s.pts;
    else neutral += s.pts;
  }
  const dir: Dir | null = bull > bear ? 'bull' : bear > bull ? 'bear' : null;
  const aligned = Math.max(bull, bear);
  const opposing = Math.min(bull, bear);
  const session = classifySession(last.ts);
  const raw = aligned + neutral - opposing * 0.5;
  let score = scaleRaw(raw);
  // confluence: independent evidence groups that support the direction (or are neutral)
  const groups = new Set<EvidenceGroup>();
  for (const s of signals) {
    const g = GROUP[s.key];
    if (g && s.pts > 0 && (s.dir === 'neutral' || s.dir === dir)) groups.add(g);
  }
  const confluence = groups.size;
  if (confluence >= 4) score += 14;
  else if (confluence === 3) score += 8;
  if (score > 0 && (session === 'LONDON' || session === 'NEW YORK')) score += 4;
  let htf: ScanResult['htf'] = null;
  if (extras.htfBars && extras.htfTf) {
    const bias = htfBias(extras.htfBars);
    const alignedHtf = bias && dir ? bias === dir : null;
    htf = { tf: extras.htfTf, bias, aligned: alignedHtf };
    if (alignedHtf === true && score > 0) { score += 8; signals.push({ key: 'htf', label: `${extras.htfTf} ✓`, dir: 'neutral', pts: 8, flag: 'bos' }); }
    if (alignedHtf === false) { score -= 15; signals.push({ key: 'htf', label: `${extras.htfTf} ✗`, dir: 'neutral', pts: -15, flag: 'bos' }); }
  }
  score = Math.round(Math.max(0, Math.min(100, score)));

  const flags: Record<ScanFlag, boolean> = { fvg: false, ob: false, sweep: false, bos: false, vol: false };
  for (const s of signals) flags[s.flag] = true;

  return {
    symbol, tf, source,
    price: last.close,
    chgPct: first.open > 0 ? ((last.close - first.open) / first.open) * 100 : 0,
    rvol: smc.rvol,
    deltaBias: last.deltaReal ? (last.delta >= 0 ? 'bull' : 'bear') : null,
    session,
    dir,
    score,
    grade: gradeFor(score),
    confluence,
    signals,
    flags,
    barTs: last.ts,
    ageBars: 0,
    htf,
    funding,
    oiChgPct: oi
  };
}

export function matchesPreset(r: ScanResult, preset: PresetId): boolean {
  switch (preset) {
    case 'smc_reversal': return r.flags.sweep && (r.flags.bos || r.flags.fvg);
    case 'of_absorption': return r.signals.some((s) => s.key === 'abs') || (r.flags.vol && r.flags.ob);
    case 'ifvg_momentum': return r.signals.some((s) => s.key === 'ifvg') || (r.flags.fvg && r.flags.bos);
    case 'vol_squeeze': return r.signals.some((s) => s.key === 'squeeze') || r.rvol >= 1.8;
    default: return true;
  }
}
