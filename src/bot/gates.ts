/**
 * Paper → demo → live promotion gates. The bot NEVER promotes itself: a gate only says
 * whether you're allowed to promote it, and you must confirm.
 */
import type { BotConfig, BotJournalEntry, BotMode, GateStatus } from './types';

export function trackRecord(entries: BotJournalEntry[]) {
  const rs = entries.filter((e) => e.rMult !== null).map((e) => e.rMult as number).reverse(); // oldest first
  const n = rs.length;
  const expectancyR = n ? rs.reduce((a, b) => a + b, 0) / n : 0;
  let peak = 0, cum = 0, maxDD = 0;
  for (const r of rs) { cum += r; peak = Math.max(peak, cum); maxDD = Math.max(maxDD, peak - cum); }
  const winRate = n ? (rs.filter((r) => r > 0).length / n) * 100 : 0;
  return { trades: n, expectancyR, maxDrawdownR: maxDD, winRate, netR: cum };
}

export function gateStatus(mode: BotMode, journal: BotJournalEntry[], cfg: BotConfig): GateStatus {
  if (mode === 'live') {
    const t = trackRecord(journal.filter((j) => j.botMode === 'live'));
    return { mode, next: null, eligible: false, trades: t.trades, need: 0, expectancyR: t.expectancyR, maxDrawdownR: t.maxDrawdownR, winRate: t.winRate, reasons: ['Already live'] };
  }
  const rule = mode === 'paper' ? cfg.gates.paperToDemo : cfg.gates.demoToLive;
  const next: BotMode = mode === 'paper' ? 'demo' : 'live';
  const t = trackRecord(journal.filter((j) => j.botMode === mode));
  const reasons: string[] = [];
  if (t.trades < rule.minTrades) reasons.push(`${t.trades}/${rule.minTrades} ${mode} trades`);
  if (t.expectancyR < rule.minExpectancyR) reasons.push(`expectancy ${t.expectancyR.toFixed(2)}R < ${rule.minExpectancyR}R`);
  if (t.maxDrawdownR > rule.maxDrawdownR) reasons.push(`drawdown ${t.maxDrawdownR.toFixed(1)}R > ${rule.maxDrawdownR}R`);
  const keys = next === 'demo' ? cfg.keys.demo : cfg.keys.live;
  if (!keys) reasons.push(`no ${next} API keys in config`);
  return { mode, next, eligible: reasons.length === 0, trades: t.trades, need: rule.minTrades, expectancyR: t.expectancyR, maxDrawdownR: t.maxDrawdownR, winRate: t.winRate, reasons };
}
