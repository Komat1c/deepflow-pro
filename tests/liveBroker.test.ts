import { describe, expect, it, vi } from 'vitest';
import type { DeepflowBridge, LiveEvent } from '../src/core/bridge';
import type { Asset, JournalEntry } from '../src/core/types';
import { NO_MGMT, posKey, type BrokerContext } from '../src/trading/broker';
import { LiveBroker } from '../src/trading/liveBroker';

const store = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };

function setup(verified = true) {
  let emit: (ev: LiveEvent) => void = () => {};
  const calls: { method: string; path: string; params: any }[] = [];
  const br = {
    isDesktop: true,
    publicGet: vi.fn(),
    keysStatus: vi.fn(), setKeys: vi.fn(), clearKeys: vi.fn(),
    liveConnect: vi.fn(async () => ({ ok: true })),
    liveDisconnect: vi.fn(async () => ({ ok: true })),
    onLiveEvent: (cb: (ev: LiveEvent) => void) => { emit = cb; return () => {}; },
    tradeRequest: vi.fn(async (method: string, path: string, params: any) => {
      calls.push({ method, path, params });
      if (path === '/v5/position/closed-pnl') return { ok: true, result: { list: [{ side: 'Sell', closedPnl: '-20.5', avgEntryPrice: '100', avgExitPrice: '90', closedSize: '2' }] } };
      if (path === '/v5/position/list' || path === '/v5/order/realtime') return { ok: true, result: { list: [] } };
      if (path === '/v5/account/wallet-balance') return { ok: true, result: { list: [{ totalEquity: '5000' }] } };
      return { ok: true, result: {} };
    })
  } as unknown as DeepflowBridge;
  const asset: Asset = { symbol: 'SOLUSDT', category: 'linear', price: 100, tick: 0.01, qtyStep: 0.1, minQty: 0.1, verified };
  const records: JournalEntry[] = [];
  const ctx: BrokerContext = { asset: () => asset, log: vi.fn(), toast: vi.fn(), chime: vi.fn(), changed: vi.fn(), record: (e) => records.push(e) };
  const lb = new LiveBroker(ctx, () => {}, br);
  return { lb, calls, records, ctx, emit: (ev: LiveEvent) => emit(ev) };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const req = { symbol: 'SOLUSDT', side: 'long' as const, qty: 2.37, slDist: 10, tpDist: 20, riskUsd: 20, setupTag: 'FVG Tap', refPrice: 100, mgmt: NO_MGMT };

describe('live broker', () => {
  it('refuses to trade before the private stream is authenticated', async () => {
    const { lb, calls } = setup();
    expect(await lb.market(req)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('sends market orders with exchange-side SL/TP and qty rounded down to the step', async () => {
    const { lb, calls, emit } = setup();
    await lb.connect();
    emit({ kind: 'status', status: 'authed' });
    await flush();
    expect(await lb.market(req)).toBe(true);
    const c = calls.find((x) => x.path === '/v5/order/create')!;
    expect(c.params).toMatchObject({ category: 'linear', side: 'Buy', orderType: 'Market', qty: '2.3', tpslMode: 'Full', stopLoss: '90.00', takeProfit: '120.00', positionIdx: 0 });
    expect(lb.balance()).toBe(5000);
  });

  it('blocks orders until instrument rules are verified from Bybit', async () => {
    const { lb, emit, calls } = setup(false);
    await lb.connect(); emit({ kind: 'status', status: 'authed' }); await flush();
    expect(await lb.market(req)).toBe(false);
    expect(calls.some((c) => c.path === '/v5/order/create')).toBe(false);
  });

  it('mirrors exchange positions and journals the close using closed-pnl', async () => {
    const { lb, emit, records } = setup();
    await lb.connect(); emit({ kind: 'status', status: 'authed' }); await flush();
    await lb.market(req);
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: 'Buy', size: '2', entryPrice: '100', stopLoss: '90', takeProfit: '120', unrealisedPnl: '0' }] });
    const p = lb.positions.get(posKey('SOLUSDT', 'long'))!;
    expect(p).toMatchObject({ side: 'long', qty: 2, entry: 100, sl: 90, tp: 120, setupTag: 'FVG Tap', riskUsd: 20 });
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: '', size: '0' }] });
    await flush(); await flush();
    expect(lb.positions.size).toBe(0);
    expect(records[0]).toMatchObject({ mode: 'live', pnl: -20.5, exit: 90, reason: 'Stop Loss', setupTag: 'FVG Tap' });
    expect(records[0].rMult).toBeCloseTo(-1.025);
  });

  it('updates stops on the exchange via trading-stop and flattens with reduce-only', async () => {
    const { lb, emit, calls } = setup();
    await lb.connect(); emit({ kind: 'status', status: 'authed' }); await flush();
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: 'Sell', size: '1.5', entryPrice: '100', stopLoss: '110', takeProfit: '80' }] });
    await lb.setStops('SOLUSDT', 'short', 100, null);
    expect(calls.find((c) => c.path === '/v5/position/trading-stop')!.params).toMatchObject({ stopLoss: '100.00', takeProfit: '0', tpslMode: 'Full' });
    await lb.flatten('SOLUSDT');
    expect(calls.some((c) => c.path === '/v5/order/cancel-all')).toBe(true);
    expect(calls.filter((c) => c.path === '/v5/order/create').at(-1)!.params).toMatchObject({ side: 'Buy', qty: '1.5', reduceOnly: true, orderType: 'Market' });
  });

  it('places TP1 as a reduce-only order, moves to break-even after it fills, and sets a native trailing stop', async () => {
    const { lb, calls, emit } = setup();
    await lb.connect(); emit({ kind: 'status', status: 'authed' }); await flush();
    await lb.market({ ...req, qty: 2, mgmt: { tp1R: 1, tp1Pct: 50, beAfterTp1: true, trailR: 0.5, trailActR: 1.5 } });
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: 'Buy', size: '2', entryPrice: '100', stopLoss: '90', takeProfit: '120' }] });
    await flush(); await flush(); await flush();
    const tp1 = calls.find((c) => c.path === '/v5/order/create' && c.params.reduceOnly);
    expect(tp1!.params).toMatchObject({ side: 'Sell', orderType: 'Limit', qty: '1.0', price: '110.00', reduceOnly: true });
    const trail = calls.find((c) => c.path === '/v5/position/trading-stop' && c.params.trailingStop);
    expect(trail!.params).toMatchObject({ trailingStop: '5.00', activePrice: '115.00' });
    // a second stream update must not place TP1 again
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: 'Buy', size: '2', entryPrice: '100', stopLoss: '90', takeProfit: '120' }] });
    await flush(); await flush();
    expect(calls.filter((c) => c.params.reduceOnly).length).toBe(1);
    // TP1 fills → size drops → stop goes to break-even on the exchange
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: 'Buy', size: '1', entryPrice: '100', stopLoss: '90', takeProfit: '120' }] });
    await flush(); await flush(); await flush();
    const be = calls.filter((c) => c.path === '/v5/position/trading-stop' && c.params.stopLoss).at(-1);
    expect(be!.params).toMatchObject({ stopLoss: '100.00', takeProfit: '120.00' });
  });

  it('uses positionIdx 1/2 in hedge mode and allows both sides', async () => {
    const { lb, calls, emit } = setup();
    lb.hedge = true;
    await lb.connect(); emit({ kind: 'status', status: 'authed' }); await flush();
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: 'Sell', size: '1', entryPrice: '100', positionIdx: 2 }] });
    expect(await lb.market(req)).toBe(true);
    expect(calls.find((c) => c.path === '/v5/order/create')!.params.positionIdx).toBe(1);
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: 'Buy', size: '2.3', entryPrice: '100', positionIdx: 1 }] });
    expect(lb.positions.size).toBe(2);
    // the short side closes (size 0, side empty) — only that side is removed
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: '', size: '0', positionIdx: 2 }] });
    expect([...lb.positions.keys()]).toEqual([posKey('SOLUSDT', 'long')]);
  });

  it('refuses to open against an existing opposite position', async () => {
    const { lb, emit, ctx } = setup();
    await lb.connect(); emit({ kind: 'status', status: 'authed' }); await flush();
    emit({ kind: 'topic', topic: 'position', data: [{ category: 'linear', symbol: 'SOLUSDT', side: 'Sell', size: '1', entryPrice: '100' }] });
    expect(await lb.market(req)).toBe(false);
    expect(ctx.toast).toHaveBeenCalledWith(expect.stringMatching(/flatten it first/));
  });

  it('tracks only plain working limit orders (not TP/SL or reduce-only)', async () => {
    const { lb, emit } = setup();
    await lb.connect(); emit({ kind: 'status', status: 'authed' }); await flush();
    emit({ kind: 'topic', topic: 'order', data: [
      { category: 'linear', orderId: 'a', symbol: 'SOLUSDT', side: 'Buy', orderType: 'Limit', orderStatus: 'New', price: '95', qty: '1', leavesQty: '1', stopOrderType: '' },
      { category: 'linear', orderId: 'b', symbol: 'SOLUSDT', side: 'Sell', orderType: 'Market', orderStatus: 'Untriggered', price: '0', qty: '1', stopOrderType: 'StopLoss' }
    ] });
    expect(lb.orders.map((o) => o.id)).toEqual(['a']);
    emit({ kind: 'topic', topic: 'order', data: [{ category: 'linear', orderId: 'a', orderStatus: 'Filled', orderType: 'Limit' }] });
    expect(lb.orders).toHaveLength(0);
  });
});
