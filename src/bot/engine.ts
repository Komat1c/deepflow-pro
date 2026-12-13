/**
 * DeepFlow algo-bot engine. Platform-independent: the Termux runtime (bot/main.ts) and the unit tests
 * inject the data source, broker factory, storage and notifier.
 */
import type { Asset, OHLCBar, Position } from '../core/types';
import { roundTick } from '../core/util';
import { TF_MS } from '../data/bars';
import type { Broker, BrokerContext } from '../trading/broker';
import { unrealized } from '../trading/broker';
import { computeSize } from '../trading/risk';
import { gateStatus } from './gates';
import { botToday, riskBlock } from './risk';
import { evaluateStrategy, MarketInput, needsHtf } from './strategies';
import type { BotConfig, BotJournalEntry, BotMode, BotSignal, BotStatus, StrategyConfig, Tf } from './types';

export const BOT_VERSION = '1.0.0';
export const MAJORS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'BNBUSDT', 'SUIUSDT', 'AVAXUSDT', 'LINKUSDT', 'ADAUSDT', 'LTCUSDT', 'NEARUSDT', 'ARBUSDT', 'OPUSDT'];

export interface DataSource {
  instruments(): Promise<Asset[]>;
  tickers(): Promise<Map<string, { price: number; funding: number | null; turnover: number }>>;
  /** CLOSED bars only, oldest first */
  klines(symbol: string, tf: Tf | string, limit: number): Promise<OHLCBar[]>;
  oiChange(symbol: string, tf: Tf): Promise<number | null>;
}

export interface Store {
  load<T>(name: string, fallback: T): T;
  save(name: string, value: unknown): void;
}

export type ManagedBroker = Broker & { connect?(): Promise<boolean>; disconnect?(): Promise<void>; ready?: boolean };

export interface EngineDeps {
  config: BotConfig;
  data: DataSource;
  store: Store;
  makeBroker(mode: BotMode, ctx: BrokerContext): ManagedBroker;
  notify(text: string): void;
  log?(level: string, msg: string): void;
  now?(): number;
}

interface PersistedState {
  mode: BotMode;
  paused: boolean;
  pauseReason: string;
  lastSignal: Record<string, number>;
  lastExit: Record<string, number>;
  wasEligible: boolean;
}

export class BotEngine {
  cfg: BotConfig;
  journal: BotJournalEntry[];
  st: PersistedState;
  broker!: ManagedBroker;
  assets = new Map<string, Asset>();
  prices = new Map<string, number>();
  logs: { ts: number; level: string; msg: string }[] = [];
  recentSignals: (BotSignal & { at: number; action: string })[] = [];
  startedAt = 0;
  lastCycleAt = 0;
  private lastRun: Partial<Record<Tf, number>> = {};
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private now: () => number;

  constructor(private d: EngineDeps) {
    this.cfg = d.config;
    this.now = d.now ?? (() => Date.now());
    this.journal = d.store.load<BotJournalEntry[]>('journal', []);
    this.st = { mode: 'paper', paused: false, pauseReason: '', lastSignal: {}, lastExit: {}, wasEligible: false, ...d.store.load<Partial<PersistedState>>('state', {}) };
  }

  // ---------------------------------------------------------------- helpers
  log(level: 'info' | 'warn' | 'error' | 'trade', msg: string) {
    this.logs.unshift({ ts: this.now(), level, msg });
    if (this.logs.length > 300) this.logs.pop();
    this.d.log?.(level, msg);
  }
  private saveState() { this.d.store.save('state', this.st); }
  private saveJournal() { this.d.store.save('journal', this.journal.slice(0, 5000)); }

  asset(symbol: string): Asset {
    return this.assets.get(symbol) ?? { symbol, category: 'linear', price: 0, tick: 0.01, qtyStep: 0.001, minQty: 0.001 };
  }

  botPositions(): Position[] {
    return [...this.broker.positions.values()].filter((p) => p.setupTag.startsWith('BOT:'));
  }

  private ctx(): BrokerContext {
    return {
      asset: (s) => this.asset(s),
      log: (m, t) => this.log(t === 'err' ? 'error' : t === 'amber' ? 'warn' : 'info', m),
      toast: (m) => this.log('warn', m),
      chime: () => {},
      changed: () => {},
      record: (e) => {
        if (!e.setupTag.startsWith('BOT:')) return; // manual trades on the same account aren't the bot's
        const entry: BotJournalEntry = { ...e, strategyId: e.setupTag.slice(4), botMode: this.st.mode };
        this.journal.unshift(entry);
        this.st.lastExit[e.symbol] = this.now();
        this.saveJournal();
        this.saveState();
        this.checkGate();
      },
      event: (kind, text) => { if (kind !== 'fill') this.d.notify(`🤖 ${text}`); }
    };
  }

  // ---------------------------------------------------------------- lifecycle
  async start(): Promise<void> {
    this.startedAt = this.now();
    try {
      for (const a of await this.d.data.instruments()) this.assets.set(a.symbol, a);
      this.log('info', `Loaded ${this.assets.size} instruments`);
    } catch (err) {
      this.log('error', `Instrument list failed: ${(err as Error).message} — orders blocked until it loads`);
    }
    await this.useMode(this.st.mode);
    this.log('info', `DeepFlow bot ${BOT_VERSION} started in ${this.st.mode.toUpperCase()} mode${this.st.paused ? ' (PAUSED)' : ''}`);
    this.d.notify(`🤖 DeepFlow bot started — ${this.st.mode.toUpperCase()}${this.st.paused ? ' (paused)' : ''}. Strategies on: ${this.enabled().map((s) => s.name).join(', ') || 'none'}`);
    // don't trade the bar that was already closed before we started
    for (const tf of this.activeTfs()) this.lastRun[tf] = Math.floor((this.now() - 3000) / TF_MS[tf]);
  }

  /** Begin the scheduler loop (5 s tick). */
  run(): void {
    this.timer = setInterval(() => this.tick().catch((e) => this.log('error', `tick: ${(e as Error).message}`)), 5000);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.broker?.disconnect?.();
  }

  private async useMode(mode: BotMode): Promise<void> {
    await this.broker?.disconnect?.();
    this.broker = this.d.makeBroker(mode, this.ctx());
    if (this.broker.connect) {
      const ok = await this.broker.connect();
      if (!ok) this.log('error', `Could not connect ${mode} account`);
    }
  }

  enabled(): StrategyConfig[] { return this.cfg.strategies.filter((s) => s.enabled); }
  activeTfs(): Tf[] { return [...new Set(this.enabled().map((s) => s.tf))]; }

  /** Called every few seconds: price updates for paper fills, and strategy runs after each bar close. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.refreshPrices();
      const now = this.now();
      const due = this.activeTfs().filter((tf) => {
        const bucket = Math.floor((now - 3000) / TF_MS[tf]); // 3 s after the close so the exchange has the final bar
        if (bucket > (this.lastRun[tf] ?? -1)) { this.lastRun[tf] = bucket; return true; }
        return false;
      });
      if (due.length) await this.runCycle(due);
    } finally {
      this.busy = false;
    }
  }

  async refreshPrices(): Promise<void> {
    try {
      const t = await this.d.data.tickers();
      for (const [s, v] of t) this.prices.set(s, v.price);
      for (const p of [...this.broker.positions.values()]) { const px = this.prices.get(p.symbol); if (px) this.broker.onPrice(p.symbol, px); }
      for (const o of [...this.broker.orders]) { const px = this.prices.get(o.symbol); if (px) this.broker.onPrice(o.symbol, px); }
    } catch (err) {
      this.log('warn', `Price refresh failed: ${(err as Error).message}`);
    }
  }

  async universe(): Promise<string[]> {
    const u = this.cfg.universe;
    if (Array.isArray(u)) return u.map((s) => s.toUpperCase());
    if (u === 'majors') return MAJORS.slice();
    const t = await this.d.data.tickers();
    return [...t.entries()].filter(([s]) => s.endsWith('USDT')).sort((a, b) => b[1].turnover - a[1].turnover).slice(0, u === 'top60' ? 60 : 30).map(([s]) => s);
  }

  // ---------------------------------------------------------------- strategy cycle
  async runCycle(tfs: Tf[]): Promise<BotSignal[]> {
    this.lastCycleAt = this.now();
    const strategies = this.enabled().filter((s) => tfs.includes(s.tf));
    if (!strategies.length) return [];
    const symbols = await this.universe();
    let tickers = new Map<string, { price: number; funding: number | null; turnover: number }>();
    try { tickers = await this.d.data.tickers(); } catch { /* optional */ }
    const signals: BotSignal[] = [];
    const barCache = new Map<string, OHLCBar[]>();
    const bars = async (sym: string, tf: string, limit: number) => {
      const k = `${sym}|${tf}`;
      if (!barCache.has(k)) barCache.set(k, await this.d.data.klines(sym, tf, limit));
      return barCache.get(k)!;
    };
    for (const sym of symbols) {
      for (const s of strategies) {
        try {
          const m: MarketInput = { symbol: sym, bars: await bars(sym, s.tf, 220), funding: tickers.get(sym)?.funding ?? null };
          if (needsHtf(s)) m.htfBars = await bars(sym, (s as { htf: string }).htf, 160);
          if (s.type === 'scanner') m.oiChgPct = await this.d.data.oiChange(sym, s.tf).catch(() => null);
          const sig = evaluateStrategy(s, m);
          if (!sig) continue;
          const key = `${s.id}|${sym}`;
          if (this.st.lastSignal[key] === sig.barTs) continue; // already handled this bar
          this.st.lastSignal[key] = sig.barTs;
          signals.push(sig);
        } catch (err) {
          this.log('warn', `${s.id} ${sym}: ${(err as Error).message}`);
        }
      }
    }
    this.saveState();
    signals.sort((a, b) => b.score - a.score);
    for (const sig of signals) await this.tryOpen(sig);
    if (!signals.length) this.log('info', `Cycle ${tfs.join('+')}: ${symbols.length} symbols, no signals`);
    return signals;
  }

  private remember(sig: BotSignal, action: string) {
    this.recentSignals.unshift({ ...sig, at: this.now(), action });
    if (this.recentSignals.length > 50) this.recentSignals.pop();
  }

  async tryOpen(sig: BotSignal): Promise<boolean> {
    const s = this.cfg.strategies.find((x) => x.id === sig.strategyId)!;
    const label = `${sig.side.toUpperCase()} ${sig.symbol} [${s.name}]`;
    if (this.st.paused) { this.remember(sig, `skipped: paused`); return false; }
    const a = this.asset(sig.symbol);
    if (!a.verified) { this.remember(sig, 'skipped: instrument rules not loaded'); return false; }
    if (this.broker.ready === false) { this.remember(sig, 'skipped: account not connected'); return false; }
    const price = this.prices.get(sig.symbol) ?? sig.ref;
    const now = this.now();
    const today = botToday(this.journal, this.st.mode, now);
    const busy = [...this.broker.positions.values()].some((p) => p.symbol === sig.symbol) || this.broker.orders.some((o) => o.symbol === sig.symbol);
    const block = riskBlock(sig, {
      risk: this.cfg.risk, now, price, openBotPositions: this.botPositions().length,
      todayTrades: today.trades + this.botPositions().length, todayNetR: today.netR,
      symbolBusy: busy, lastExitTs: this.st.lastExit[sig.symbol]
    });
    if (block) { this.remember(sig, `skipped: ${block}`); this.log('info', `Signal ${label} skipped — ${block}`); return false; }

    const equity = this.broker.equity((sym) => this.prices.get(sym));
    if (!(equity > 0)) { this.remember(sig, 'skipped: equity unknown'); return false; }
    const slDist = Math.abs(price - sig.stop);
    const size = computeSize({
      equity, riskPct: this.cfg.risk.riskPctPerTrade, slDist, maxLev: this.cfg.risk.maxLeverage, rr: s.rr,
      tick: a.tick, lastPrice: price, manualQty: null, qtyStep: a.qtyStep, minQty: a.minQty, maxQty: a.maxMktQty
    });
    if (!size.ok) { this.remember(sig, `skipped: ${size.reason}`); this.log('warn', `Signal ${label} skipped — ${size.reason}`); return false; }
    const target = sig.side === 'long' ? price + slDist * s.rr : price - slDist * s.rr;
    const ok = await this.broker.market({
      symbol: sig.symbol, side: sig.side, qty: size.qty, slDist, tpDist: slDist * s.rr,
      sl: roundTick(sig.stop, a.tick), tp: roundTick(target, a.tick),
      riskUsd: size.riskUsd, setupTag: `BOT:${s.id}`, refPrice: price, mgmt: s.mgmt
    });
    this.remember(sig, ok ? `OPENED ${size.qty}` : 'order rejected');
    if (ok) {
      const msg = `${label} ${size.qty} @ ~${price} · SL ${roundTick(sig.stop, a.tick)} · TP ${roundTick(target, a.tick)} · risk $${size.riskUsd.toFixed(2)} · ${sig.reasons.slice(0, 4).join(', ')}`;
      this.log('trade', `OPEN ${msg}`);
      this.d.notify(`🤖 ${this.st.mode.toUpperCase()} OPEN ${msg}`);
    }
    return ok;
  }

  // ---------------------------------------------------------------- controls
  pause(reason = 'paused by user') { this.st.paused = true; this.st.pauseReason = reason; this.saveState(); this.log('warn', `Bot paused: ${reason}`); }
  resume() { this.st.paused = false; this.st.pauseReason = ''; this.saveState(); this.log('info', 'Bot resumed'); }

  /** Kill switch: close every bot position and pause. */
  async flattenAll(): Promise<number> {
    this.pause('kill switch (flatten all)');
    const syms = [...new Set(this.botPositions().map((p) => p.symbol))];
    for (const s of syms) await this.broker.flatten(s, this.prices.get(s) ?? 0);
    this.d.notify(`🛑 Bot flattened ${syms.length} symbol(s) and paused`);
    return syms.length;
  }

  checkGate() {
    const g = gateStatus(this.st.mode, this.journal, this.cfg);
    if (g.eligible && !this.st.wasEligible) this.d.notify(`🎓 Bot qualifies for ${g.next?.toUpperCase()}: ${g.trades} trades, expectancy ${g.expectancyR.toFixed(2)}R. Promote it from the app or with /promote ${g.next} CONFIRM`);
    this.st.wasEligible = g.eligible;
    this.saveState();
  }

  /** Move to the next mode. Requires the gate AND an explicit confirmation word. */
  async promote(target: BotMode, confirm: string): Promise<{ ok: boolean; error?: string }> {
    if (confirm !== 'CONFIRM') return { ok: false, error: 'Type CONFIRM to promote' };
    const g = gateStatus(this.st.mode, this.journal, this.cfg);
    if (g.next !== target) return { ok: false, error: `From ${this.st.mode} you can only go to ${g.next ?? 'nothing'}` };
    if (!g.eligible) return { ok: false, error: `Not eligible yet: ${g.reasons.join('; ')}` };
    if (this.botPositions().length) return { ok: false, error: 'Close the bot\'s open positions first' };
    this.st.mode = target;
    this.st.wasEligible = false;
    this.saveState();
    await this.useMode(target);
    this.log('warn', `PROMOTED to ${target.toUpperCase()}`);
    this.d.notify(`⚠️ Bot promoted to ${target.toUpperCase()}${target === 'live' ? ' — REAL MONEY' : ''}`);
    return { ok: true };
  }

  /** Step back down (always allowed, e.g. live → demo or demo → paper). */
  async demote(target: BotMode): Promise<{ ok: boolean; error?: string }> {
    const order: BotMode[] = ['paper', 'demo', 'live'];
    if (order.indexOf(target) >= order.indexOf(this.st.mode)) return { ok: false, error: 'Can only move down' };
    if (this.botPositions().length) return { ok: false, error: 'Close the bot\'s open positions first' };
    this.st.mode = target;
    this.saveState();
    await this.useMode(target);
    this.log('warn', `Moved down to ${target.toUpperCase()}`);
    return { ok: true };
  }

  updateConfig(next: BotConfig) {
    this.cfg = next;
    for (const tf of this.activeTfs()) if (this.lastRun[tf] === undefined) this.lastRun[tf] = Math.floor((this.now() - 3000) / TF_MS[tf]);
    this.log('info', 'Config updated');
  }

  status(): BotStatus {
    const now = this.now();
    const tfs = this.activeTfs();
    const next = tfs.length ? Math.min(...tfs.map((tf) => (Math.floor(now / TF_MS[tf]) + 1) * TF_MS[tf] + 3000)) : 0;
    return {
      version: BOT_VERSION,
      mode: this.st.mode,
      paused: this.st.paused,
      pauseReason: this.st.pauseReason,
      startedAt: this.startedAt,
      lastCycleAt: this.lastCycleAt,
      nextCycleAt: next,
      equity: this.broker.equity((s) => this.prices.get(s)),
      today: botToday(this.journal, this.st.mode, now),
      gate: gateStatus(this.st.mode, this.journal, this.cfg),
      positions: this.botPositions().map((p) => {
        const px = this.prices.get(p.symbol) ?? p.entry;
        const u = unrealized(p, px) + p.realizedPartial;
        return { symbol: p.symbol, side: p.side, qty: p.qty, entry: p.entry, sl: p.sl, tp: p.tp, strategy: p.setupTag.slice(4), upnl: u, r: p.riskUsd ? u / p.riskUsd : null };
      }),
      orders: this.broker.orders.length,
      recentSignals: this.recentSignals.slice(0, 30),
      logs: this.logs.slice(0, 80),
      exchange: this.st.mode === 'paper' ? 'paper (simulated fills on live Bybit prices)' : this.st.mode === 'demo' ? 'Bybit demo' : 'Bybit MAINNET'
    };
  }
}
