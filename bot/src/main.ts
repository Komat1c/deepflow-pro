/**
 * DeepFlow Bot — headless algo runner for Termux / any Node 22+.
 *
 *   node deepflow-bot.mjs init                 create config.json (random API token)
 *   node deepflow-bot.mjs run                  start trading (paper until you promote it)
 *   node deepflow-bot.mjs status               show mode, gate progress, today
 *   node deepflow-bot.mjs promote demo CONFIRM move up a mode (bot must be stopped, gate passed)
 *   node deepflow-bot.mjs demote paper         move down a mode
 *   node deepflow-bot.mjs keys demo            enter demo API key/secret (hidden prompt)
 *   node deepflow-bot.mjs telegram             set a Telegram bot token + chat id
 *
 * Data folder: --dir <path>, or $DEEPFLOW_BOT_DIR, or ~/.deepflow-bot
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { defaultConfig, validateConfig } from '../../src/bot/config';
import { BOT_VERSION, BotEngine, ManagedBroker } from '../../src/bot/engine';
import { gateStatus } from '../../src/bot/gates';
import type { BotConfig, BotJournalEntry, BotMode } from '../../src/bot/types';
import { LiveBroker } from '../../src/trading/liveBroker';
import { PaperBroker } from '../../src/trading/paperBroker';
import { bybitData, fileStore, installLocalStorage, makeLogger, nodeBridge, readJson, writeJsonAtomic } from './node';
import { publicConfig, startServer } from './server';
import { startTelegramCommands, telegramSender } from './telegram';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const DIR = path.resolve(flag('--dir') ?? process.env.DEEPFLOW_BOT_DIR ?? path.join(os.homedir(), '.deepflow-bot'));
const CONFIG = path.join(DIR, 'config.json');
const [cmd = 'help', a1, a2] = args;

function loadConfig(): BotConfig {
  if (!fs.existsSync(CONFIG)) { console.error(`No config at ${CONFIG}. Run:  node deepflow-bot.mjs init`); process.exit(1); }
  const raw = readJson<BotConfig | null>(CONFIG, null);
  if (!raw) { console.error(`${CONFIG} is not valid JSON`); process.exit(1); }
  // fill in anything new from the defaults (forward-compatible config files)
  const def = defaultConfig(raw.api?.token ?? '');
  const cfg: BotConfig = { ...def, ...raw, risk: { ...def.risk, ...raw.risk }, api: { ...def.api, ...raw.api }, keys: { ...def.keys, ...raw.keys } };
  const errs = validateConfig(cfg);
  if (errs.length) { console.error('config.json has problems:\n  - ' + errs.join('\n  - ')); process.exit(1); }
  return cfg;
}
const saveConfig = (c: BotConfig) => writeJsonAtomic(CONFIG, c);

function ask(q: string, hidden = false): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) (rl as any)._writeToOutput = (s: string) => { if (s.includes(q)) process.stdout.write(s); };
  return new Promise((res) => rl.question(q, (v) => { rl.close(); if (hidden) process.stdout.write('\n'); res(v.trim()); }));
}

/** One running bot per data folder. */
function lock() {
  const file = path.join(DIR, 'bot.pid');
  const old = Number(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 0);
  if (old && old !== process.pid) {
    try { process.kill(old, 0); console.error(`Another bot is already running (pid ${old}). Stop it first.`); process.exit(1); } catch { /* stale */ }
  }
  fs.writeFileSync(file, String(process.pid));
  return () => { try { if (Number(fs.readFileSync(file, 'utf8')) === process.pid) fs.unlinkSync(file); } catch { /* ignore */ } };
}
const running = () => {
  const file = path.join(DIR, 'bot.pid');
  const pid = Number(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 0);
  if (!pid) return 0;
  try { process.kill(pid, 0); return pid; } catch { return 0; }
};

async function main() {
  if (typeof (globalThis as any).WebSocket !== 'function' || Number(process.versions.node.split('.')[0]) < 22) {
    console.error(`DeepFlow bot needs Node 22 or newer (you have ${process.versions.node}). In Termux: pkg upgrade && pkg install nodejs`);
    process.exit(1);
  }
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  switch (cmd) {
    case 'init': {
      if (fs.existsSync(CONFIG) && a1 !== '--force') { console.log(`Config already exists: ${CONFIG}\n(use "init --force" to overwrite)`); break; }
      const cfg = defaultConfig(crypto.randomBytes(24).toString('base64url'));
      saveConfig(cfg);
      console.log(`✔ Created ${CONFIG}

Your app connection token (Bot tab → Connect):
  ${cfg.api.token}

The bot starts in PAPER mode with ${cfg.strategies.filter((s) => s.enabled).map((s) => s.name).join(', ')} enabled.
Edit strategies/risk in the app's Bot tab or in config.json, then:
  node deepflow-bot.mjs run`);
      break;
    }
    case 'keys': {
      const which = a1 === 'live' ? 'live' : a1 === 'demo' ? 'demo' : null;
      if (!which) { console.log('Usage: keys demo | keys live | keys clear'); if (a1 !== 'clear') break; }
      const cfg = loadConfig();
      if (a1 === 'clear') { cfg.keys = { demo: null, live: null }; saveConfig(cfg); console.log('Keys removed.'); break; }
      console.log(`Create a ${which === 'demo' ? 'DEMO-trading' : 'MAINNET'} API key on Bybit with ONLY "Contract → Orders + Positions" permission.\nNever enable Withdraw or Transfer. Restrict it to your IP if you can.`);
      const apiKey = await ask('API key: ');
      const apiSecret = await ask('API secret (hidden): ', true);
      if (!apiKey || !apiSecret) { console.log('Cancelled.'); break; }
      cfg.keys[which!] = { apiKey, apiSecret };
      saveConfig(cfg);
      console.log(`✔ ${which} keys saved to ${CONFIG} (file is readable only by you).`);
      break;
    }
    case 'telegram': {
      const cfg = loadConfig();
      if (a1 === 'clear') { cfg.telegram = null; saveConfig(cfg); console.log('Telegram removed.'); break; }
      console.log('1) In Telegram talk to @BotFather → /newbot → copy the token\n2) Send any message to your new bot\n3) Get your chat id from @userinfobot');
      const token = await ask('Bot token (hidden): ', true);
      const chatId = await ask('Your chat id: ');
      if (!token || !chatId) { console.log('Cancelled.'); break; }
      cfg.telegram = { token, chatId };
      saveConfig(cfg);
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text: '✅ DeepFlow bot connected. Send /help' }) }).catch(() => null);
      console.log(r?.ok ? '✔ Test message sent.' : '⚠ Saved, but the test message failed — check token and chat id.');
      break;
    }
    case 'status': {
      const cfg = loadConfig();
      const pid = running();
      if (pid) {
        try {
          const r = await fetch(`http://127.0.0.1:${cfg.api.port}/status`, { headers: { authorization: `Bearer ${cfg.api.token}` } });
          const s = (await r.json()) as ReturnType<BotEngine['status']>;
          console.log(`Running (pid ${pid}) — ${s.mode.toUpperCase()}${s.paused ? ` PAUSED: ${s.pauseReason}` : ''}\nEquity $${s.equity.toFixed(2)} · today ${s.today.trades} trades, ${s.today.netR.toFixed(2)}R\nPositions: ${s.positions.map((p) => `${p.side} ${p.symbol}`).join(', ') || 'none'}\nNext: ${s.gate.next ?? '—'} ${s.gate.eligible ? 'ELIGIBLE' : s.gate.reasons.join('; ')}`);
          break;
        } catch { /* fall through to offline status */ }
      }
      const st = readJson<{ mode?: BotMode; paused?: boolean }>(path.join(DIR, 'state.json'), {});
      const journal = readJson<BotJournalEntry[]>(path.join(DIR, 'journal.json'), []);
      const g = gateStatus(st.mode ?? 'paper', journal, cfg);
      console.log(`Not running. Mode ${(st.mode ?? 'paper').toUpperCase()}${st.paused ? ' (paused)' : ''}\nGate → ${g.next ?? '—'}: ${g.trades} trades, expectancy ${g.expectancyR.toFixed(2)}R, max DD ${g.maxDrawdownR.toFixed(1)}R — ${g.eligible ? 'ELIGIBLE' : g.reasons.join('; ')}`);
      break;
    }
    case 'promote': case 'demote': {
      const cfg = loadConfig();
      if (running()) {
        const r = await fetch(`http://127.0.0.1:${cfg.api.port}/${cmd}`, { method: 'POST', headers: { authorization: `Bearer ${cfg.api.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ target: a1, confirm: a2 }) });
        const j = (await r.json()) as any;
        console.log(r.ok ? `✔ Now ${j.mode.toUpperCase()}` : `✘ ${j.error}`);
        break;
      }
      const engine = await buildEngine(cfg, false);
      const r = cmd === 'promote' ? await engine.promote(a1 as BotMode, a2 ?? '') : await engine.demote(a1 as BotMode);
      console.log(r.ok ? `✔ Now ${engine.st.mode.toUpperCase()}` : `✘ ${r.error}`);
      await engine.stop();
      process.exit(0);
    }
    case 'config': console.log(JSON.stringify(publicConfig(loadConfig()), null, 2)); break;
    case 'token': console.log(loadConfig().api.token); break;
    case 'run': await run(); break;
    case 'version': case '--version': console.log(BOT_VERSION); break;
    default:
      console.log(`DeepFlow Bot ${BOT_VERSION}
Commands: init | run | status | keys demo|live|clear | telegram [clear] | promote <demo|live> CONFIRM | demote <paper|demo> | config | token
Data folder: ${DIR}`);
  }
}

async function buildEngine(cfg: BotConfig, withServices: boolean) {
  const log = makeLogger(DIR);
  const flushStorage = installLocalStorage(DIR);
  process.on('exit', flushStorage);
  const tg = withServices ? telegramSender(cfg.telegram, log) : () => {};
  const engine: BotEngine = new BotEngine({
    config: cfg,
    data: bybitData(),
    store: fileStore(DIR),
    notify: tg,
    log: (l, m) => log(l, m),
    makeBroker: (mode, ctx): ManagedBroker => {
      if (mode === 'paper') return new PaperBroker('paper', ctx, 'df_bot_paper', cfg.paperBalance);
      const creds = cfg.keys[mode];
      if (!creds) throw new Error(`No ${mode} API keys — run: node deepflow-bot.mjs keys ${mode}`);
      const bridge = nodeBridge(mode === 'demo' ? 'demo' : 'mainnet', creds, log);
      return new LiveBroker(ctx, (s, d) => log(s === 'authed' ? 'info' : 'warn', `${mode} account: ${s}${d ? ` (${d})` : ''}`), bridge) as unknown as ManagedBroker;
    }
  });
  await engine.start();
  return engine;
}

async function run() {
  const cfg = loadConfig();
  const unlock = lock();
  const engine = await buildEngine(cfg, true);
  let current = cfg;
  const server = startServer(engine, () => current, (c) => { current = c; saveConfig(c); }, makeLogger(DIR));
  const stopTg = startTelegramCommands(cfg.telegram, engine, telegramSender(cfg.telegram, makeLogger(DIR)), makeLogger(DIR));
  engine.run();
  const shutdown = async (sig: string) => {
    engine.log('info', `Stopping (${sig}). Open positions keep their exchange-side stops.`);
    stopTg();
    server.close();
    await engine.stop();
    unlock();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (e) => engine.log('error', `unhandled: ${(e as Error)?.message ?? e}`));
}

main().catch((e) => { console.error(e); process.exit(1); });
