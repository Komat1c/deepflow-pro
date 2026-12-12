/**
 * Smart Money Concepts + orderflow analysis.
 * Pure function of (bars, options): no globals, no DOM — runs in the chart AND the scanner worker.
 */
import type { Dir, OHLCBar } from '../core/types';
import { bollingerAt, rvol as rvolAt, wilderATR } from './indicators';

export interface SmcOptions {
  swingLen: number;
  internalLen: number;
  eqLen: number;
  /** EQH/EQL tolerance as a multiple of ATR */
  eqThresholdAtr: number;
  obMitigation: 'highlow' | 'close';
  fvgAutoThreshold: boolean;
}

export const DEFAULT_SMC: SmcOptions = {
  swingLen: 20,
  internalLen: 5,
  eqLen: 3,
  eqThresholdAtr: 0.12,
  obMitigation: 'highlow',
  fvgAutoThreshold: true
};

export interface Zone { dir: Dir; top: number; bot: number; startIdx: number; }
export interface Fvg extends Zone { mid: number; }
export interface Structure { scope: 'internal' | 'swing'; tag: 'BOS' | 'CHoCH' | 'iBOS' | 'iCHoCH'; dir: Dir; idx1: number; idx2: number; level: number; }
export interface EqLevel { dir: Dir; label: 'EQH' | 'EQL'; idx1: number; idx2: number; level: number; }
export interface SwingLabel { idx: number; price: number; text: 'HH' | 'HL' | 'LH' | 'LL'; dir: Dir; }
export interface Sweep { idx: number; dir: Dir; level: number; label: string; }
export interface SessionBox {
  id: SessionId; dayKey: string; startIdx: number; endIdx: number;
  high: number; low: number; highSwept: boolean; lowSwept: boolean; closed: boolean;
}

export type SessionId = 'ASIA' | 'LONDON' | 'NEW YORK' | 'OFF';

export interface SmcResult {
  atr: number[];
  fvgs: Fvg[];
  ifvgs: Zone[];
  structures: Structure[];
  internalOBs: Zone[];
  swingOBs: Zone[];
  eqLevels: EqLevel[];
  swingLabels: SwingLabel[];
  sweeps: Sweep[];
  sessionBoxes: SessionBox[];
  trailing: { top: number; topIdx: number; bot: number; botIdx: number } | null;
  swingTrend: -1 | 0 | 1;
  internalTrend: -1 | 0 | 1;
  /** last-bar metrics */
  rvol: number;
  absorption: Dir | null;
  bbBreakout: Dir | null;
  bbSqueeze: boolean;
}

/** Sessions are defined in UTC (market convention), independent of the viewer's timezone. */
export function classifySession(ts: number): SessionId {
  const h = new Date(ts).getUTCHours();
  if (h < 8) return 'ASIA';
  if (h < 13) return 'LONDON';
  if (h < 21) return 'NEW YORK';
  return 'OFF';
}

interface Pivot { level: number | null; last: number | null; crossed: boolean; idx: number; }
const pivot = (): Pivot => ({ level: null, last: null, crossed: false, idx: -1 });

export function analyzeSMC(bars: OHLCBar[], opts: SmcOptions = DEFAULT_SMC): SmcResult {
  const n = bars.length;
  const out: SmcResult = {
    atr: [], fvgs: [], ifvgs: [], structures: [], internalOBs: [], swingOBs: [],
    eqLevels: [], swingLabels: [], sweeps: [], sessionBoxes: [],
    trailing: null, swingTrend: 0, internalTrend: 0,
    rvol: 1, absorption: null, bbBreakout: null, bbSqueeze: false
  };
  if (n < 6) return out;

  // 1. Wilder ATR(14) per bar + volatility-parsed highs/lows (high-volatility bars are inverted, as in LuxAlgo SMC)
  const atr = wilderATR(bars, 14);
  out.atr = atr;
  const parsedH = new Array<number>(n);
  const parsedL = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const hv = bars[i].high - bars[i].low >= 2 * atr[i];
    parsedH[i] = hv ? bars[i].low : bars[i].high;
    parsedL[i] = hv ? bars[i].high : bars[i].low;
  }

  // 2. Session boxes + sweeps of prior (closed) session highs/lows
  let cur: SessionBox | null = null;
  for (let i = 0; i < n; i++) {
    const id = classifySession(bars[i].ts);
    const dayKey = new Date(bars[i].ts).toISOString().slice(0, 10);
    if (!cur || cur.id !== id || cur.dayKey !== dayKey) {
      if (cur) cur.closed = true;
      cur = { id, dayKey, startIdx: i, endIdx: i, high: bars[i].high, low: bars[i].low, highSwept: false, lowSwept: false, closed: false };
      out.sessionBoxes.push(cur);
    } else {
      cur.endIdx = i;
      cur.high = Math.max(cur.high, bars[i].high);
      cur.low = Math.min(cur.low, bars[i].low);
    }
    for (const prev of out.sessionBoxes) {
      if (!prev.closed || prev.id === 'OFF') continue;
      if (!prev.highSwept && bars[i].high > prev.high) {
        prev.highSwept = true;
        if (bars[i].close < prev.high) out.sweeps.push({ idx: i, dir: 'bear', level: prev.high, label: `${prev.id} H` });
      }
      if (!prev.lowSwept && bars[i].low < prev.low) {
        prev.lowSwept = true;
        if (bars[i].close > prev.low) out.sweeps.push({ idx: i, dir: 'bull', level: prev.low, label: `${prev.id} L` });
      }
    }
  }

  // 3. Fair value gaps (auto threshold) and inversion FVGs
  let cumAbs = 0;
  const fvgs: Fvg[] = [];
  const ifvgs: Zone[] = [];
  for (let i = 0; i < n; i++) {
    const c = bars[i];
    for (let k = ifvgs.length - 1; k >= 0; k--) {
      const z = ifvgs[k];
      if ((z.dir === 'bull' && c.close < z.bot) || (z.dir === 'bear' && c.close > z.top)) ifvgs.splice(k, 1);
    }
    for (let k = fvgs.length - 1; k >= 0; k--) {
      const z = fvgs[k];
      if (z.dir === 'bull' && c.close < z.bot) { ifvgs.push({ dir: 'bear', top: z.top, bot: z.bot, startIdx: i }); fvgs.splice(k, 1); continue; }
      if (z.dir === 'bear' && c.close > z.top) { ifvgs.push({ dir: 'bull', top: z.top, bot: z.bot, startIdx: i }); fvgs.splice(k, 1); continue; }
      if ((z.dir === 'bull' && c.low < z.bot) || (z.dir === 'bear' && c.high > z.top)) fvgs.splice(k, 1);
    }
    if (i >= 2) {
      const c2 = bars[i - 2], c1 = bars[i - 1];
      const deltaPct = c1.open > 0 ? (c1.close - c1.open) / (c1.open * 100) : 0;
      cumAbs += Math.abs(deltaPct);
      const thresh = opts.fvgAutoThreshold ? (cumAbs / (i - 1)) * 2 : 0;
      if (c.low > c2.high && c1.close > c2.high && deltaPct > thresh) {
        fvgs.push({ dir: 'bull', top: c.low, bot: c2.high, mid: (c.low + c2.high) / 2, startIdx: i - 1 });
      } else if (c.high < c2.low && c1.close < c2.low && -deltaPct > thresh) {
        fvgs.push({ dir: 'bear', top: c2.low, bot: c.high, mid: (c2.low + c.high) / 2, startIdx: i - 1 });
      }
    }
  }
  out.fvgs = fvgs.slice(-8);
  out.ifvgs = ifvgs.slice(-4);

  // 4. Pivots (non-repainting), BOS / CHoCH, order blocks, EQH/EQL, swing sweeps
  const swH = pivot(), swL = pivot(), inH = pivot(), inL = pivot(), eqH = pivot(), eqL = pivot();
  let legSw = 0, legIn = 0, legEq = 0;
  let trailing: SmcResult['trailing'] = null;

  const stepPivot = (i: number, len: number, prevLeg: number, pH: Pivot, pL: Pivot, kind: 'swing' | 'internal' | 'eq'): number => {
    if (i < len) return prevLeg;
    const p = i - len;
    let hiAfter = -Infinity, loAfter = Infinity;
    for (let j = p + 1; j <= i; j++) {
      if (bars[j].high > hiAfter) hiAfter = bars[j].high;
      if (bars[j].low < loAfter) loAfter = bars[j].low;
    }
    let leg = prevLeg;
    if (bars[p].high > hiAfter) leg = 0;
    else if (bars[p].low < loAfter) leg = 1;
    if (leg === prevLeg) return leg;

    if (leg === 1) { // new pivot low
      const lvl = bars[p].low;
      if (kind === 'eq' && pL.level !== null && Math.abs(pL.level - lvl) < opts.eqThresholdAtr * atr[p]) {
        out.eqLevels.push({ dir: 'bull', label: 'EQL', idx1: pL.idx, idx2: p, level: lvl });
      }
      pL.last = pL.level; pL.level = lvl; pL.crossed = false; pL.idx = p;
      if (kind === 'swing') {
        if (pL.last !== null) out.swingLabels.push({ idx: p, price: lvl, text: lvl < pL.last ? 'LL' : 'HL', dir: 'bull' });
        trailing = trailing ?? { top: -Infinity, topIdx: p, bot: Infinity, botIdx: p };
        trailing.bot = lvl; trailing.botIdx = p;
      }
    } else { // new pivot high
      const lvl = bars[p].high;
      if (kind === 'eq' && pH.level !== null && Math.abs(pH.level - lvl) < opts.eqThresholdAtr * atr[p]) {
        out.eqLevels.push({ dir: 'bear', label: 'EQH', idx1: pH.idx, idx2: p, level: lvl });
      }
      pH.last = pH.level; pH.level = lvl; pH.crossed = false; pH.idx = p;
      if (kind === 'swing') {
        if (pH.last !== null) out.swingLabels.push({ idx: p, price: lvl, text: lvl > pH.last ? 'HH' : 'LH', dir: 'bear' });
        trailing = trailing ?? { top: -Infinity, topIdx: p, bot: Infinity, botIdx: p };
        trailing.top = lvl; trailing.topIdx = p;
      }
    }
    return leg;
  };

  const storeOB = (pIdx: number, curIdx: number, dir: Dir, internal: boolean) => {
    if (pIdx < 0 || pIdx >= curIdx) return;
    let best = pIdx;
    for (let k = pIdx; k < curIdx; k++) {
      if (dir === 'bear' ? parsedH[k] > parsedH[best] : parsedL[k] < parsedL[best]) best = k;
    }
    const ob: Zone = { dir, top: Math.max(parsedH[best], parsedL[best]), bot: Math.min(parsedH[best], parsedL[best]), startIdx: best };
    const arr = internal ? out.internalOBs : out.swingOBs;
    arr.unshift(ob);
    if (arr.length > 6) arr.pop();
  };

  const swept = new Set<string>();
  for (let i = 0; i < n; i++) {
    const c = bars[i];
    if (trailing) {
      const t = trailing as NonNullable<SmcResult['trailing']>;
      if (c.high >= t.top) { t.top = c.high; t.topIdx = i; }
      if (c.low <= t.bot) { t.bot = c.low; t.botIdx = i; }
    }
    legSw = stepPivot(i, opts.swingLen, legSw, swH, swL, 'swing');
    legIn = stepPivot(i, opts.internalLen, legIn, inH, inL, 'internal');
    legEq = stepPivot(i, opts.eqLen, legEq, eqH, eqL, 'eq');

    // Swing-pivot liquidity sweeps: wick through the latest internal pivot, close back inside
    if (inH.level !== null && i > inH.idx && c.high > inH.level && c.close < inH.level && !swept.has(`h${inH.idx}`)) {
      swept.add(`h${inH.idx}`);
      out.sweeps.push({ idx: i, dir: 'bear', level: inH.level, label: 'Swing H' });
    }
    if (inL.level !== null && i > inL.idx && c.low < inL.level && c.close > inL.level && !swept.has(`l${inL.idx}`)) {
      swept.add(`l${inL.idx}`);
      out.sweeps.push({ idx: i, dir: 'bull', level: inL.level, label: 'Swing L' });
    }

    if (inH.level !== null && !inH.crossed && c.close > inH.level && inH.level !== swH.level) {
      inH.crossed = true;
      out.structures.push({ scope: 'internal', tag: out.internalTrend === -1 ? 'iCHoCH' : 'iBOS', dir: 'bull', idx1: inH.idx, idx2: i, level: inH.level });
      out.internalTrend = 1;
      storeOB(inH.idx, i, 'bull', true);
    }
    if (inL.level !== null && !inL.crossed && c.close < inL.level && inL.level !== swL.level) {
      inL.crossed = true;
      out.structures.push({ scope: 'internal', tag: out.internalTrend === 1 ? 'iCHoCH' : 'iBOS', dir: 'bear', idx1: inL.idx, idx2: i, level: inL.level });
      out.internalTrend = -1;
      storeOB(inL.idx, i, 'bear', true);
    }
    if (swH.level !== null && !swH.crossed && c.close > swH.level) {
      swH.crossed = true;
      out.structures.push({ scope: 'swing', tag: out.swingTrend === -1 ? 'CHoCH' : 'BOS', dir: 'bull', idx1: swH.idx, idx2: i, level: swH.level });
      out.swingTrend = 1;
      storeOB(swH.idx, i, 'bull', false);
    }
    if (swL.level !== null && !swL.crossed && c.close < swL.level) {
      swL.crossed = true;
      out.structures.push({ scope: 'swing', tag: out.swingTrend === 1 ? 'CHoCH' : 'BOS', dir: 'bear', idx1: swL.idx, idx2: i, level: swL.level });
      out.swingTrend = -1;
      storeOB(swL.idx, i, 'bear', false);
    }

    const bearSrc = opts.obMitigation === 'close' ? c.close : c.high;
    const bullSrc = opts.obMitigation === 'close' ? c.close : c.low;
    const alive = (ob: Zone) => !(ob.dir === 'bear' && bearSrc > ob.top) && !(ob.dir === 'bull' && bullSrc < ob.bot);
    out.internalOBs = out.internalOBs.filter(alive);
    out.swingOBs = out.swingOBs.filter(alive);
  }
  out.trailing = trailing;
  out.sweeps.sort((a, b) => a.idx - b.idx);

  // 5. Last-bar metrics: RVOL, absorption (REAL delta only), Bollinger breakout & squeeze
  const li = n - 1;
  const last = bars[li];
  out.rvol = rvolAt(bars, li, 20);
  if (last.deltaReal && out.rvol >= 1.45) {
    const rng = Math.max(1e-12, last.high - last.low);
    const closePos = (last.close - last.low) / rng;
    // Aggressive sellers absorbed: negative delta but price closes in the upper part of the bar (and vice versa)
    if (last.delta < 0 && closePos >= 0.6) out.absorption = 'bull';
    else if (last.delta > 0 && closePos <= 0.4) out.absorption = 'bear';
  }
  const bb = bollingerAt(bars, li, 20, 2);
  if (bb) {
    if (last.close > bb.upper) out.bbBreakout = 'bull';
    else if (last.close < bb.lower) out.bbBreakout = 'bear';
    // squeeze: current bandwidth in the lowest 20% of the last 100 bars
    const widths: number[] = [];
    for (let k = Math.max(19, li - 100); k <= li; k++) {
      const b = bollingerAt(bars, k, 20, 2);
      if (b) widths.push(b.width);
    }
    if (widths.length >= 20 && bb.width > 0) {
      const sorted = widths.slice().sort((a, b) => a - b);
      out.bbSqueeze = bb.width <= sorted[Math.floor(sorted.length * 0.2)];
    }
  }
  return out;
}
