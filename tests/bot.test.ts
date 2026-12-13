import { beforeEach, describe, expect, it } from 'vitest';
import type { Asset, OHLCBar } from '../src/core/types';
import { defaultConfig, validateConfig } from '../src/bot/config';
import { BotEngine, DataSource, Store } from '../src/bot/engine';
import { gateStatus, trackRecord } from '../src/bot/gates';
import { riskBlock } from '../src/bot/risk';
import { evalClassic, ruleCheck, stopPrice } from '../src/bot/strategies';
import type { BotConfig, BotJournalEntry, BotSignal, ClassicStrategy } from '../src/bot/types';
import { emaSeries, rsiSeries } from '../src/engine/indicators';
import { scoreSymbol } from '../src/engine/scanner-core';
import { PaperBroker } from '../src/trading/paperBroker';

const mem = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };

const T0 = Date.UTC(2026, 0, 5, 9, 0); // London session
const H = 3_600_000;
/** A downtrend that turns into an uptrend: produces an EMA 5/12 bull cross on the last bar. */
function crossBars(n = 80, t0 = T0): OHLCBar[] {
  const out: OHLCBar[] = [];
  for (let i = 0; i < n; i++) {
    const c = i < n - 6 ? 100 - i * 0.2 : 100 - (n - 6) * 0.2 + (i - (n - 6)) * 2.2;
    out.push({ ts: t0 + i * H, open: c - 0.1, high: c + 0.4, low: c - 0.4, close: c, vol: 10, delta: 0, deltaReal: false });
  }
  return out;
}
const ema: ClassicStrategy = {
  id: 'ema', name: 'EMA', type: 'classic', algo: 'ema_cross', enabled: true, tf: '1H', side: 'both',
  params: { fast: 5, slow: 12 }, stop: { mode: 'atr', value: 1.5 }, rr: 2, mgmt: { tp1R: null, tp1Pct: 50, beAfterTp1: true, trailR: null, trailActR: 1 }
};

describe('indicators for classic strategies', () => {
  it('EMA seeds with the SMA and RSI is 100 in a straight uptrend', () => {
    const up: OHLCBar[] = Array.from({ length: 30 }, (_, i) => ({ ts: i, open: i, high: i, low: i, close: i + 1, vol: 1, delta: 0, deltaReal: false }));
    expect(emaSeries(up, 5)[4]).toBeCloseTo(3);
    expect(rsiSeries(up, 14)[20]).toBe(100);
    expect(Number.isNaN(rsiSeries(up, 14)[5])).toBe(true);
  });
});

describe('strategies', () => {
  it('fires an EMA cross only on the crossing bar, with an ATR stop and RR target', () => {
    const b = crossBars();
    // find the bar where the cross happens and evaluate there
    const f = emaSeries(b, 5), s = emaSeries(b, 12);
    const i = f.findIndex((v, k) => k > 12 && f[k - 1] <= s[k - 1] && v > s[k]);
    expect(i).toBeGreaterThan(0);
    const sig = evalClassic(ema, { symbol: 'X', bars: b.slice(0, i + 1) })!;
    expect(sig.side).toBe('long');
    expect(sig.stop).toBeLessThan(sig.ref);
    expect(sig.target - sig.ref).toBeCloseTo((sig.ref - sig.stop) * 2);
    expect(evalClassic(ema, { symbol: 'X', bars: b.slice(0, i + 2) })).toBeNull(); // next bar: no new cross
    expect(evalClassic({ ...ema, side: 'short' }, { symbol: 'X', bars: b.slice(0, i + 1) })).toBeNull();
  });

  it('computes stops in all modes', () => {
    const b = crossBars();
    const last = b[b.length - 1].close;
    expect(stopPrice(b, 'long', { mode: 'pct', value: 1 })).toBeCloseTo(last * 0.99);
    expect(stopPrice(b, 'short', { mode: 'atr', value: 1 })!).toBeGreaterThan(last);
    expect(stopPrice(b, 'long', { mode: 'structure', value: 1.5 })!).toBeLessThan(last);
  });

  it('evaluates rule conditions against scanner output', () => {
    const b = crossBars();
    const r = scoreSymbol('X', b, '1H', 'live')!;
    expect(ruleCheck({ kind: 'metric', key: 'score', op: '>=', value: 0 }, r, b)).toBe(true);
    expect(ruleCheck({ kind: 'metric', key: 'rsi', op: '>', value: 50 }, r, b)).toBe(true);
    expect(ruleCheck({ kind: 'trend', key: 'above_ema', len: 5 }, r, b)).toBe(true);
    expect(ruleCheck({ kind: 'trend', key: 'below_ema', len: 5 }, r, b)).toBe(false);
  });
});

describe('risk checks', () => {
  const sig: BotSignal = { strategyId: 's', symbol: 'X', side: 'long', tf: '1H', barTs: 0, ref: 100, stop: 98, target: 104, score: 80, reasons: [] };
  const base = { risk: defaultConfig('x'.repeat(16)).risk, now: T0, price: 100, openBotPositions: 0, todayTrades: 0, todayNetR: 0, symbolBusy: false, lastExitTs: undefined };
  it('allows a clean signal and blocks each limit', () => {
    expect(riskBlock(sig, base)).toBeNull();
    expect(riskBlock(sig, { ...base, todayNetR: -2 })).toMatch(/daily loss/);
    expect(riskBlock(sig, { ...base, todayTrades: 6 })).toMatch(/trades\/day/);
    expect(riskBlock(sig, { ...base, openBotPositions: 2 })).toMatch(/open positions/);
    expect(riskBlock(sig, { ...base, symbolBusy: true })).toMatch(/already has/);
    expect(riskBlock(sig, { ...base, lastExitTs: T0 - 10 * 60_000 })).toMatch(/cooling/);
    expect(riskBlock(sig, { ...base, price: 97.9 })).toMatch(/beyond the stop/);
    expect(riskBlock(sig, { ...base, price: 101.2 })).toMatch(/ran 0.60R/);
    expect(riskBlock(sig, { ...base, risk: { ...base.risk, sessions: ['ASIA'] } })).toMatch(/session LONDON/);
  });
});

describe('gates', () => {
  const cfg = defaultConfig('x'.repeat(16));
  const j = (r: number, mode: 'paper' | 'demo' = 'paper'): BotJournalEntry => ({ id: Math.random(), symbol: 'X', side: 'long', qty: 1, entry: 1, exit: 1, pnl: r, rMult: r, reason: '', setupTag: 'BOT:s', entryTs: 0, exitTs: 0, note: '', mode: 'paper', strategyId: 's', botMode: mode });
  it('measures expectancy and drawdown', () => {
    const t = trackRecord([j(1), j(-1), j(-1), j(2)]); // newest first → oldest: 2, -1, -1, 1
    expect(t.expectancyR).toBeCloseTo(0.25);
    expect(t.maxDrawdownR).toBeCloseTo(2);
  });
  it('requires trades, positive expectancy and keys before demo', () => {
    const many = Array.from({ length: 20 }, (_, k) => j(k % 2 ? 1.5 : -1));
    expect(gateStatus('paper', many, cfg).reasons).toEqual(['no demo API keys in config']);
    const withKeys = { ...cfg, keys: { demo: { apiKey: 'a', apiSecret: 'b' }, live: null } };
    expect(gateStatus('paper', many, withKeys).eligible).toBe(true);
    expect(gateStatus('paper', many.slice(0, 5), withKeys).eligible).toBe(false);
    expect(gateStatus('demo', many, withKeys).trades).toBe(0); // paper trades don't count toward live
  });
  it('validates configs', () => {
    expect(validateConfig(cfg)).toEqual([]);
    expect(validateConfig({ ...cfg, risk: { ...cfg.risk, riskPctPerTrade: 50 } })[0]).toMatch(/riskPctPerTrade/);
  });
});

describe('engine (fake exchange)', () => {
  let price: number;
  let bars: OHLCBar[];
  let notes: string[];
  let store: Map<string, unknown>;
  const asset: Asset = { symbol: 'SOLUSDT', category: 'linear', price: 100, tick: 0.01, qtyStep: 0.1, minQty: 0.1, verified: true };

  const data: DataSource = {
    instruments: async () => [asset],
    tickers: async () => new Map([['SOLUSDT', { price, funding: null, turnover: 1e9 }]]),
    klines: async () => bars,
    oiChange: async () => null
  };
  const mkStore = (): Store => ({ load: (n, f) => (store.has(n) ? structuredClone(store.get(n)) : f) as any, save: (n, v) => void store.set(n, structuredClone(v)) });

  function engine(cfgPatch: Partial<BotConfig> = {}, now = () => Date.now()) {
    const cfg: BotConfig = { ...defaultConfig('x'.repeat(20)), universe: ['SOLUSDT'], strategies: [ema], ...cfgPatch };
    return new BotEngine({
      config: cfg, data, store: mkStore(), notify: (t) => notes.push(t), now,
      makeBroker: (_mode, ctx) => new PaperBroker('paper', ctx, null, cfg.paperBalance)
    });
  }

  beforeEach(() => {
    mem.clear(); notes = []; store = new Map();
    // candles that end around now, so 'today' in the journal matches the paper broker's real clock
    const all = crossBars(80, Math.floor(Date.now() / H) * H - 120 * H);
    const f = emaSeries(all, 5), s = emaSeries(all, 12);
    const i = f.findIndex((v, k) => k > 12 && f[k - 1] <= s[k - 1] && v > s[k]);
    bars = all.slice(0, i + 1);
    price = bars[bars.length - 1].close;
  });

  it('opens a sized paper trade on a signal, never twice for the same bar, and journals the stop-out', async () => {
    const e = engine();
    await e.start();
    const sigs = await e.runCycle(['1H']);
    expect(sigs).toHaveLength(1);
    const pos = e.botPositions();
    expect(pos).toHaveLength(1);
    expect(pos[0]).toMatchObject({ symbol: 'SOLUSDT', side: 'long', setupTag: 'BOT:ema' });
    // risk ≈ 0.5% of $10k = $50 (or less if the 5x leverage cap kicks in)
    expect(pos[0].riskUsd!).toBeLessThanOrEqual(50.01);
    expect(notes.some((n) => n.includes('OPEN LONG SOLUSDT'))).toBe(true);
    expect(await e.runCycle(['1H'])).toHaveLength(0); // same bar → deduped
    // price falls through the stop
    price = pos[0].sl! - 0.5;
    await e.refreshPrices();
    expect(e.botPositions()).toHaveLength(0);
    expect(e.journal[0]).toMatchObject({ botMode: 'paper', strategyId: 'ema', reason: 'Stop Loss' });
    expect(e.journal[0].rMult!).toBeLessThan(-0.9);
    expect(e.status().today.trades).toBe(1);
  });

  it('respects pause, the kill switch and persisted state', async () => {
    const e = engine();
    await e.start();
    e.pause();
    await e.runCycle(['1H']);
    expect(e.botPositions()).toHaveLength(0);
    expect(e.recentSignals[0].action).toMatch(/paused/);
    // restart: still paused, still deduped
    const e2 = engine();
    await e2.start();
    expect(e2.st.paused).toBe(true);
    e2.resume();
    expect(await e2.runCycle(['1H'])).toHaveLength(0);
  });

  it('flatten-all closes bot positions and pauses', async () => {
    const e = engine();
    await e.start();
    await e.runCycle(['1H']);
    expect(e.botPositions()).toHaveLength(1);
    expect(await e.flattenAll()).toBe(1);
    expect(e.botPositions()).toHaveLength(0);
    expect(e.st.paused).toBe(true);
  });

  it('will not promote without CONFIRM, eligibility and keys', async () => {
    const e = engine();
    await e.start();
    expect((await e.promote('demo', 'yes')).error).toMatch(/CONFIRM/);
    expect((await e.promote('live', 'CONFIRM')).error).toMatch(/only go to demo/);
    expect((await e.promote('demo', 'CONFIRM')).error).toMatch(/Not eligible/);
    expect(e.st.mode).toBe('paper');
  });
});

import { checkBotRequest } from '../src/bot/api';
describe('app → bot requests', () => {
  const base = { base: 'http://127.0.0.1:8790', token: 't', method: 'GET' as const, path: '/status' };
  it('only allows the bot routes on a bare http(s) host', () => {
    expect(checkBotRequest(base)).toEqual({ url: 'http://127.0.0.1:8790/status' });
    expect(checkBotRequest({ ...base, method: 'PUT', path: '/config' })).toEqual({ url: 'http://127.0.0.1:8790/config' });
    expect('error' in checkBotRequest({ ...base, path: '/v5/order/create' })).toBe(true);
    expect('error' in checkBotRequest({ ...base, method: 'POST', path: '/status' })).toBe(true);
    expect('error' in checkBotRequest({ ...base, base: 'file:///etc' })).toBe(true);
    expect('error' in checkBotRequest({ ...base, base: 'http://127.0.0.1:8790/evil' })).toBe(true);
  });
});
