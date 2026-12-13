import { localDayKey } from '../core/util';
import { classifySession } from '../engine/smc';
import type { BotJournalEntry, BotMode, BotSignal, RiskConfig } from './types';

export function botToday(journal: BotJournalEntry[], mode: BotMode, now: number) {
  const day = localDayKey(now);
  let trades = 0, netR = 0;
  for (const j of journal) {
    if (j.botMode !== mode || localDayKey(j.exitTs) !== day) continue;
    trades++;
    netR += j.rMult ?? 0;
  }
  return { trades, netR };
}

export interface RiskContext {
  risk: RiskConfig;
  now: number;
  price: number;
  openBotPositions: number;
  /** today's closed trades + trades still open count toward the daily cap */
  todayTrades: number;
  todayNetR: number;
  symbolBusy: boolean;
  lastExitTs: number | undefined;
}

/** Returns why a signal must be skipped, or null if it may be traded. */
export function riskBlock(sig: BotSignal, c: RiskContext): string | null {
  const r = c.risk;
  const session = classifySession(c.now);
  if (!r.sessions.includes(session)) return `session ${session} disabled`;
  if (c.todayNetR <= -Math.abs(r.maxDailyLossR)) return `daily loss limit (${c.todayNetR.toFixed(2)}R)`;
  if (c.todayTrades >= r.maxTradesPerDay) return `max ${r.maxTradesPerDay} trades/day reached`;
  if (c.openBotPositions >= r.maxOpenPositions) return `max ${r.maxOpenPositions} open positions`;
  if (c.symbolBusy) return `${sig.symbol} already has a position/order`;
  if (c.lastExitTs !== undefined && c.now - c.lastExitTs < r.cooldownMinutes * 60_000) return `${sig.symbol} cooling down`;
  const risk = Math.abs(sig.ref - sig.stop);
  if (!(risk > 0)) return 'zero risk distance';
  if (sig.side === 'long' ? c.price <= sig.stop : c.price >= sig.stop) return 'price already beyond the stop';
  const moved = ((c.price - sig.ref) * (sig.side === 'long' ? 1 : -1)) / risk;
  if (moved > r.maxChaseR) return `price ran ${moved.toFixed(2)}R past the signal (max ${r.maxChaseR}R)`;
  return null;
}
