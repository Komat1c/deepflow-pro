import type { ExecMode, JournalEntry } from '../core/types';
import { floorStep, localDayKey } from '../core/util';

export interface SizerInput {
  equity: number;
  riskPct: number;
  /** stop distance in price units (from ticks, % or ATR — resolved by the caller) */
  slDist: number;
  rr: number;
  tick: number;
  /** hard cap on notional / equity */
  maxLev: number;
  lastPrice: number;
  manualQty: number | null;
  qtyStep: number;
  minQty: number;
  maxQty?: number;
}

export interface SizerResult {
  ok: boolean;
  reason?: string;
  qty: number;
  /** risk actually taken AFTER rounding qty to the exchange step */
  riskUsd: number;
  slDist: number;
  tpDist: number;
  lev: number;
}

export function computeSize(i: SizerInput): SizerResult {
  const slDist = Math.max(i.tick * 2, i.slDist);
  const tpDist = slDist * Math.max(0.1, i.rr);
  const targetRisk = Math.max(0, i.equity) * (Math.max(0, i.riskPct) / 100);
  const raw = i.manualQty !== null ? i.manualQty : targetRisk / slDist;
  let qty = floorStep(raw, i.qtyStep);
  let reason: string | undefined;
  if (i.maxQty && qty > i.maxQty) { qty = floorStep(i.maxQty, i.qtyStep); reason = `Capped at max market qty ${i.maxQty}`; }
  const levCapQty = i.lastPrice > 0 ? floorStep((i.equity * i.maxLev) / i.lastPrice, i.qtyStep) : qty;
  if (qty > levCapQty) { qty = levCapQty; reason = `Capped at ${i.maxLev}x leverage — stop is too tight for this risk %`; }
  const ok = qty > 0 && qty >= i.minQty;
  if (!ok) reason = `Qty ${qty} is below the minimum ${i.minQty} — widen risk % or tighten the stop`;
  const riskUsd = qty * slDist;
  const lev = i.equity > 0 ? (qty * i.lastPrice) / i.equity : 0;
  return { ok, reason, qty, riskUsd, slDist, tpDist, lev };
}

export interface GuardSettings { enabled: boolean; maxLossR: number; maxTrades: number; overrideDay: string | null; }

export function todayStats(journal: JournalEntry[], mode: ExecMode, now = Date.now()) {
  const today = localDayKey(now);
  let trades = 0, netR = 0;
  for (const j of journal) {
    if (j.mode !== mode || localDayKey(j.exitTs) !== today) continue;
    trades++;
    netR += j.rMult ?? 0;
  }
  return { trades, netR };
}

/** Daily guardrail. Uses the LOCAL calendar day; a manual override only lasts for the day it was made. */
export function guardState(g: GuardSettings, journal: JournalEntry[], mode: ExecMode, now = Date.now()) {
  const stats = todayStats(journal, mode, now);
  if (mode === 'replay') return { locked: false, reason: '', stats, overridden: false };
  const overridden = g.overrideDay === localDayKey(now);
  let locked = false, reason = '';
  if (g.enabled && !overridden) {
    if (stats.netR <= -Math.abs(g.maxLossR)) { locked = true; reason = `Daily loss cap hit (${stats.netR.toFixed(2)}R)`; }
    else if (stats.trades >= g.maxTrades) { locked = true; reason = `Max trades reached (${stats.trades}/${g.maxTrades})`; }
  }
  return { locked, reason, stats, overridden };
}
