import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset, JournalEntry } from '../src/core/types';
import { floorStep, roundTick } from '../src/core/util';
import { computeSize, guardState } from '../src/trading/risk';
import { PaperBroker } from '../src/trading/paperBroker';
import { NO_MGMT, posKey, type BrokerContext } from '../src/trading/broker';

describe('rounding', () => {
  it('floors qty to the exchange step without float noise', () => {
    expect(floorStep(1.23456, 0.001)).toBe(1.234);
    expect(floorStep(0.3, 0.1)).toBe(0.3);
    expect(floorStep(7.99, 1)).toBe(7);
    expect(roundTick(0.1 + 0.2, 0.1)).toBe(0.3);
  });
});

describe('position sizer', () => {
  const base = { equity: 10_000, riskPct: 1, slDist: 20, maxLev: 100, rr: 2, tick: 0.5, lastPrice: 100, manualQty: null, qtyStep: 0.001, minQty: 0.001 };

  it('sizes to risk and reports the risk actually taken after rounding', () => {
    const r = computeSize(base); // $100 risk / $20 stop = 5 qty
    expect(r.ok).toBe(true);
    expect(r.qty).toBe(5);
    expect(r.riskUsd).toBeCloseTo(100);
    expect(r.tpDist).toBe(40);
  });

  it('caps size at the max leverage', () => {
    const r = computeSize({ ...base, lastPrice: 100_000, slDist: 4, maxLev: 5 }); // $100 / $4 = 25 BTC → $2.5M notional
    expect(r.qty).toBe(0.5); // 5 × $10k / $100k
    expect(r.lev).toBeCloseTo(5);
    expect(r.riskUsd).toBeCloseTo(2);
    expect(r.reason).toMatch(/5x leverage/);
  });

  it('refuses quantities below the exchange minimum', () => {
    const r = computeSize({ ...base, equity: 10, qtyStep: 1, minQty: 1 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/below the minimum/);
  });
});

describe('daily guardrail', () => {
  const now = new Date(2026, 11, 13, 15, 0).getTime();
  const trade = (r: number, mode: 'paper' | 'live' = 'paper', ts = now): JournalEntry => ({
    id: Math.random(), symbol: 'BTCUSDT', side: 'long', qty: 1, entry: 1, exit: 1, pnl: r * 100, rMult: r,
    reason: 'x', setupTag: 'x', entryTs: ts, exitTs: ts, note: '', mode
  });
  const g = { enabled: true, maxLossR: 2, maxTrades: 5, overrideDay: null };

  it('locks after the loss cap', () => {
    expect(guardState(g, [trade(-1), trade(-1.2)], 'paper', now).locked).toBe(true);
  });
  it('counts only the current execution mode', () => {
    expect(guardState(g, [trade(-3, 'live')], 'paper', now).locked).toBe(false);
  });
  it('uses the local calendar day', () => {
    const yesterday = new Date(2026, 11, 12, 23, 30).getTime();
    expect(guardState(g, [trade(-3, 'paper', yesterday)], 'paper', now).locked).toBe(false);
  });
  it('override only lasts for the day it was made', () => {
    const o = { ...g, overrideDay: '2026-12-12' };
    expect(guardState(o, [trade(-3)], 'paper', now).locked).toBe(true);
    expect(guardState({ ...g, overrideDay: '2026-12-13' }, [trade(-3)], 'paper', now).locked).toBe(false);
  });
});

describe('paper broker', () => {
  const asset: Asset = { symbol: 'BTCUSDT', category: 'linear', price: 100, tick: 0.5, qtyStep: 0.001, minQty: 0.001 };
  let records: JournalEntry[];
  let ctx: BrokerContext;
  beforeEach(() => {
    records = [];
    ctx = { asset: () => asset, log: vi.fn(), toast: vi.fn(), chime: vi.fn(), changed: vi.fn(), record: (e) => records.push(e) };
  });
  const req = { symbol: 'BTCUSDT', side: 'long' as const, qty: 2, slDist: 10, tpDist: 20, riskUsd: 20, setupTag: 'Test', refPrice: 100, mgmt: NO_MGMT };

  it('hits the stop loss and records -1R', async () => {
    const b = new PaperBroker('paper', ctx, null);
    await b.market(req);
    expect(b.positions.get(posKey('BTCUSDT', 'long'))!.sl).toBe(90);
    b.onPrice('BTCUSDT', 89.5);
    expect(b.positions.size).toBe(0);
    expect(records[0].reason).toBe('Stop Loss');
    expect(records[0].rMult).toBeCloseTo(-1);
  });

  it('fills a limit order and attaches stops relative to the fill', async () => {
    const b = new PaperBroker('paper', ctx, null);
    await b.limit({ ...req, side: 'short' }, 110);
    b.onPrice('BTCUSDT', 105);
    expect(b.positions.size).toBe(0);
    b.onPrice('BTCUSDT', 110);
    const p = b.positions.get(posKey('BTCUSDT', 'short'))!;
    expect(p.side).toBe('short');
    expect(p.sl).toBe(120);
    expect(p.tp).toBe(90);
  });

  it('takes a partial at TP1, moves the stop to break-even and books one journal entry', async () => {
    const b = new PaperBroker('paper', ctx, null);
    await b.market({ ...req, mgmt: { ...NO_MGMT, tp1R: 1, tp1Pct: 50, beAfterTp1: true } }); // 2 @ 100, SL 90, TP 120, TP1 110
    const p = b.positions.get(posKey('BTCUSDT', 'long'))!;
    expect(p.tp1).toMatchObject({ price: 110, qty: 1, done: false });
    b.onPrice('BTCUSDT', 110);
    expect(p.qty).toBe(1);
    expect(p.sl).toBe(100);
    expect(records).toHaveLength(0);
    b.onPrice('BTCUSDT', 99.5); // stopped at break-even on the rest
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ qty: 2, reason: 'TP1 + Break-even' });
    expect(records[0].pnl).toBeCloseTo(10);
    expect(records[0].rMult).toBeCloseTo(0.5);
    expect(records[0].exit).toBeCloseTo(105);
  });

  it('trails the stop once activated and exits on the trailing stop', async () => {
    const b = new PaperBroker('paper', ctx, null);
    await b.market({ ...req, tpDist: 1000, mgmt: { ...NO_MGMT, trailR: 0.5, trailActR: 1 } }); // 1R = 10, trail 5, activates at 110
    const p = b.positions.get(posKey('BTCUSDT', 'long'))!;
    b.onPrice('BTCUSDT', 108);
    expect(p.sl).toBe(90);
    b.onPrice('BTCUSDT', 112);
    expect(p.trail!.active).toBe(true);
    expect(p.sl).toBe(107);
    b.onPrice('BTCUSDT', 120);
    expect(p.sl).toBe(115);
    b.onPrice('BTCUSDT', 116); // pullback above the stop: stop must not move down
    expect(p.sl).toBe(115);
    b.onPrice('BTCUSDT', 114.5);
    expect(records[0].reason).toBe('Trailing stop');
    expect(records[0].pnl).toBeCloseTo(30);
  });

  it('one-way mode reverses; hedge mode keeps both sides', async () => {
    const oneWay = new PaperBroker('paper', ctx, null);
    await oneWay.market(req);
    await oneWay.market({ ...req, side: 'short' });
    expect([...oneWay.positions.keys()]).toEqual([posKey('BTCUSDT', 'short')]);
    expect(records[0].reason).toBe('Reverse');

    const hedge = new PaperBroker('paper', ctx, null);
    hedge.hedge = true;
    await hedge.market(req);
    await hedge.market({ ...req, side: 'short' });
    expect(hedge.positions.size).toBe(2);
    await hedge.flatten('BTCUSDT', 100);
    expect(hedge.positions.size).toBe(0);
  });

  it('uses absolute SL/TP from a drag-to-place ticket', async () => {
    const b = new PaperBroker('paper', ctx, null);
    await b.limit({ ...req, sl: 95, tp: 130 }, 101);
    b.onPrice('BTCUSDT', 101);
    const p = b.positions.get(posKey('BTCUSDT', 'long'))!;
    expect(p).toMatchObject({ entry: 101, sl: 95, tp: 130, riskDist: 6 });
  });

  it('keeps replay trades in their own account and mode', async () => {
    const replay = new PaperBroker('replay', ctx, null, 50_000);
    await replay.market(req);
    replay.onPrice('BTCUSDT', 120);
    expect(records[0].mode).toBe('replay');
    expect(replay.balance()).toBeCloseTo(50_040);
  });
});
