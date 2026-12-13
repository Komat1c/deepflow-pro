/** Telegram notifications + commands for the bot (only from your configured chat). */
import type { BotEngine } from '../../src/bot/engine';
import type { BotMode } from '../../src/bot/types';

export function telegramSender(cfg: { token: string; chatId: string } | null, log: (l: string, m: string) => void) {
  const sent: number[] = [];
  return (text: string) => {
    if (!cfg) return;
    const now = Date.now();
    while (sent.length && now - sent[0] > 60_000) sent.shift();
    if (sent.length >= 20) return;
    sent.push(now);
    fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.chatId, text: text.slice(0, 3900), disable_web_page_preview: true })
    }).then(async (r) => { if (!r.ok) log('warn', `Telegram HTTP ${r.status}: ${await r.text()}`); })
      .catch((e) => log('warn', `Telegram: ${(e as Error).message}`));
  };
}

const HELP = `DeepFlow bot commands:
/status — mode, equity, positions, today
/pause — stop opening new trades
/resume — start again
/flatten — KILL SWITCH: close bot positions and pause
/promote demo CONFIRM — move up a mode (when eligible)
/demote paper — move down a mode
/gate — progress toward the next mode`;

export function startTelegramCommands(cfg: { token: string; chatId: string } | null, engine: BotEngine, reply: (t: string) => void, log: (l: string, m: string) => void) {
  if (!cfg) return () => {};
  let offset = 0;
  let stopped = false;
  const fmt = () => {
    const s = engine.status();
    const pos = s.positions.map((p) => `• ${p.side.toUpperCase()} ${p.qty} ${p.symbol} @ ${p.entry} ${p.r !== null ? `${p.r >= 0 ? '+' : ''}${p.r.toFixed(2)}R` : ''} (${p.strategy})`).join('\n') || 'none';
    return `🤖 ${s.mode.toUpperCase()}${s.paused ? ` — PAUSED (${s.pauseReason})` : ''}\nEquity $${s.equity.toFixed(2)} · today ${s.today.trades} trades ${s.today.netR >= 0 ? '+' : ''}${s.today.netR.toFixed(2)}R\nPositions:\n${pos}`;
  };
  const handle = async (text: string) => {
    const [cmd, a1, a2] = text.trim().split(/\s+/);
    switch (cmd.toLowerCase().replace(/@\w+$/, '')) {
      case '/start': case '/help': return reply(HELP);
      case '/status': return reply(fmt());
      case '/pause': engine.pause('paused from Telegram'); return reply('⏸ Paused. Open positions keep their exchange stops.');
      case '/resume': engine.resume(); return reply('▶️ Resumed.');
      case '/flatten': { const n = await engine.flattenAll(); return reply(`🛑 Flattened ${n} symbol(s). Bot paused.`); }
      case '/gate': { const g = engine.status().gate; return reply(g.next ? `Next: ${g.next.toUpperCase()} — ${g.eligible ? 'ELIGIBLE ✅' : g.reasons.join('; ')}\n${g.trades} trades, expectancy ${g.expectancyR.toFixed(2)}R, max DD ${g.maxDrawdownR.toFixed(1)}R` : 'Already live.'); }
      case '/promote': { const r = await engine.promote(a1 as BotMode, a2 ?? ''); return reply(r.ok ? `⚠️ Now ${a1?.toUpperCase()}` : `Not promoted: ${r.error}`); }
      case '/demote': { const r = await engine.demote(a1 as BotMode); return reply(r.ok ? `Now ${a1?.toUpperCase()}` : `Not changed: ${r.error}`); }
      default: return reply('Unknown command. /help');
    }
  };
  const poll = async () => {
    while (!stopped) {
      try {
        const r = await fetch(`https://api.telegram.org/bot${cfg.token}/getUpdates?timeout=25&offset=${offset}`);
        const j = (await r.json()) as { ok: boolean; result: any[] };
        for (const u of j.result ?? []) {
          offset = u.update_id + 1;
          const m = u.message;
          if (!m?.text || String(m.chat?.id) !== String(cfg.chatId)) continue; // ignore everyone else
          await handle(m.text).catch((e) => reply(`Error: ${(e as Error).message}`));
        }
      } catch (e) {
        log('warn', `Telegram poll: ${(e as Error).message}`);
        await new Promise((res) => setTimeout(res, 10_000));
      }
    }
  };
  poll();
  return () => { stopped = true; };
}
