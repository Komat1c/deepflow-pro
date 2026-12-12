/**
 * Live Bybit V5 broker (USDT perpetuals; one-way or hedge position mode).
 *
 *  - SL/TP are attached ON THE EXCHANGE (tpslMode=Full) so they survive an app crash.
 *  - Positions, orders and equity come only from Bybit's private stream.
 *  - Trade management runs on the exchange too: TP1 is a reduce-only limit order, the
 *    break-even move uses /v5/position/trading-stop, and the trailing stop is Bybit's native trailingStop.
 *  - Signing happens in the Electron main process behind an endpoint whitelist.
 */
import { bridge as defaultBridge, DeepflowBridge, LiveEvent } from '../core/bridge';
import type { Position, Side, TradeMgmt, WorkingOrder } from '../core/types';
import { decimalsForStep, floorStep, roundTick, uid } from '../core/util';
import { Broker, BrokerContext, mgmtLevels, NO_MGMT, OrderRequest, posKey, resolveStops, unrealized } from './broker';

const META_KEY = 'deepflow_v11_live_meta';
interface Meta {
  riskUsd: number | null;
  riskDist: number | null;
  setupTag: string;
  entryTs: number;
  mgmt: TradeMgmt;
  origQty?: number;
  tp1Placed?: boolean;
  tp1Price?: number;
  tp1Qty?: number;
  beDone?: boolean;
  trailSet?: boolean;
}

export type LiveStatus = 'offline' | 'connecting' | 'authed' | 'auth_failed' | 'closed' | 'error';

export class LiveBroker implements Broker {
  readonly mode = 'live' as const;
  readonly positions = new Map<string, Position>();
  readonly orders: WorkingOrder[] = [];
  hedge = false;
  status: LiveStatus = 'offline';
  statusDetail = '';
  private walletEquity = 0;
  private realizedSession = 0;
  private meta: Record<string, Meta> = {};
  private unsub: (() => void) | null = null;
  private busy = new Set<string>();

  constructor(private ctx: BrokerContext, private onStatus: (s: LiveStatus, detail: string) => void, private br: DeepflowBridge | undefined = defaultBridge) {
    try { this.meta = JSON.parse(localStorage.getItem(META_KEY) || '{}'); } catch { this.meta = {}; }
  }

  get ready() { return this.status === 'authed'; }
  private saveMeta() { try { localStorage.setItem(META_KEY, JSON.stringify(this.meta)); } catch { /* ignore */ } }
  private idx(side: Side) { return this.hedge ? (side === 'long' ? 1 : 2) : 0; }

  async connect(): Promise<boolean> {
    const br = this.br;
    if (!br) { this.setStatus('error', 'Live trading needs the desktop app'); return false; }
    this.unsub?.();
    this.unsub = br.onLiveEvent((ev) => this.handle(ev));
    const r = await br.liveConnect();
    if (!r.ok) { this.setStatus('error', r.error || 'connect failed'); return false; }
    return true;
  }

  async disconnect(): Promise<void> {
    this.unsub?.(); this.unsub = null;
    if (this.br) await this.br.liveDisconnect();
    this.positions.clear();
    this.orders.length = 0;
    this.setStatus('offline', '');
  }

  private setStatus(s: LiveStatus, detail: string) { this.status = s; this.statusDetail = detail; this.onStatus(s, detail); }

  private async req(method: 'GET' | 'POST', path: string, params: Record<string, unknown>) {
    if (!this.br) return { ok: false, error: 'desktop bridge unavailable' } as { ok: boolean; error?: string; result?: any };
    return this.br.tradeRequest(method, path, params);
  }

  private async syncSnapshot(): Promise<void> {
    const [pos, ord, wal] = await Promise.all([
      this.req('GET', '/v5/position/list', { category: 'linear', settleCoin: 'USDT' }),
      this.req('GET', '/v5/order/realtime', { category: 'linear', settleCoin: 'USDT' }),
      this.req('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' })
    ]);
    if (pos.ok) { this.positions.clear(); this.applyPositions(pos.result?.list ?? [], false); }
    if (ord.ok) { this.orders.length = 0; this.applyOrders(ord.result?.list ?? []); }
    if (wal.ok) { const eq = Number(wal.result?.list?.[0]?.totalEquity); if (Number.isFinite(eq) && eq > 0) this.walletEquity = eq; }
    this.ctx.changed();
  }

  private handle(ev: LiveEvent): void {
    if (ev.kind === 'status') {
      this.setStatus(ev.status, ev.detail ?? '');
      if (ev.status === 'authed') { this.ctx.log('Bybit private stream authenticated', 'ok'); this.syncSnapshot(); }
      if (ev.status === 'auth_failed') this.ctx.log(`Bybit auth failed: ${ev.detail ?? ''}`, 'err');
      return;
    }
    if (!Array.isArray(ev.data)) return;
    if (ev.topic === 'position') this.applyPositions(ev.data, true);
    else if (ev.topic === 'order') this.applyOrders(ev.data);
    else if (ev.topic === 'wallet') { const eq = Number(ev.data[0]?.totalEquity); if (Number.isFinite(eq) && eq > 0) this.walletEquity = eq; }
    else if (ev.topic === 'execution') {
      for (const x of ev.data) {
        if (x.category && x.category !== 'linear') continue;
        const msg = `[LIVE] Fill: ${x.side} ${x.execQty} ${x.symbol} @ ${x.execPrice}`;
        this.ctx.log(msg, 'ok');
        this.ctx.event?.('fill', msg);
      }
    }
    this.ctx.changed();
  }

  private sideOf(p: any): Side | null {
    if (p.side === 'Buy') return 'long';
    if (p.side === 'Sell') return 'short';
    const i = Number(p.positionIdx ?? 0);
    return i === 1 ? 'long' : i === 2 ? 'short' : null;
  }

  private applyPositions(list: any[], detectCloses: boolean): void {
    for (const p of list) {
      if (p.category && p.category !== 'linear') continue;
      const symbol = String(p.symbol);
      const size = Number(p.size) || 0;
      let side = this.sideOf(p);
      if (size <= 0 && side === null) {
        // one-way close: find whichever side we had
        side = this.positions.has(posKey(symbol, 'long')) ? 'long' : this.positions.has(posKey(symbol, 'short')) ? 'short' : null;
      }
      if (!side) continue;
      const key = posKey(symbol, side);
      const prev = this.positions.get(key);
      if (size > 0 && (p.side === 'Buy' || p.side === 'Sell')) {
        const m = this.meta[key];
        const entry = Number(p.avgPrice ?? p.entryPrice) || prev?.entry || 0;
        const sl = Number(p.stopLoss) || null;
        const tp = Number(p.takeProfit) || null;
        const riskDist = m?.riskDist ?? (sl ? Math.abs(entry - sl) : 0);
        if (m && m.origQty === undefined) { m.origQty = size; this.saveMeta(); }
        const origQty = m?.origQty ?? prev?.origQty ?? size;
        const pos: Position = {
          symbol, side, qty: size, entry, sl, tp,
          riskUsd: m?.riskUsd ?? (riskDist ? riskDist * size : null),
          setupTag: m?.setupTag ?? 'External', entryTs: m?.entryTs ?? (Number(p.createdTime) || Date.now()),
          mfe: prev?.mfe ?? 0, mae: prev?.mae ?? 0, mode: 'live',
          origQty, riskDist, realizedPartial: 0, exitValue: 0,
          tp1: m?.tp1Placed && m.tp1Price ? { price: m.tp1Price, qty: m.tp1Qty ?? 0, done: size < origQty - 1e-9 } : null,
          trail: Number(p.trailingStop) > 0 ? { actPrice: 0, dist: Number(p.trailingStop), active: true } : null,
          peak: prev?.peak ?? entry,
          exchUpnl: Number(p.unrealisedPnl) || 0
        };
        this.positions.set(key, pos);
        if (detectCloses || m) this.manage(key, pos);
      } else if (prev) {
        this.positions.delete(key);
        if (detectCloses) this.recordClose(prev);
      }
    }
  }

  /** Exchange-side trade management: TP1 reduce-only order, break-even after TP1, native trailing stop. */
  private async manage(key: string, pos: Position): Promise<void> {
    const m = this.meta[key];
    if (!m || this.busy.has(key)) return;
    this.busy.add(key);
    try {
      const a = this.ctx.asset(pos.symbol);
      const riskDist = m.riskDist ?? pos.riskDist;
      if (!riskDist) return;
      const lv = mgmtLevels(pos.side, pos.entry, riskDist, m.mgmt);
      const origQty = m.origQty ?? pos.qty;

      if (lv.tp1Price !== null && !m.tp1Placed) {
        const qty = floorStep(origQty * (m.mgmt.tp1Pct / 100), a.qtyStep);
        m.tp1Placed = true; // set first so a second stream update cannot place it twice
        this.saveMeta();
        if (qty >= a.minQty && qty < pos.qty) {
          const r = await this.req('POST', '/v5/order/create', {
            category: 'linear', symbol: pos.symbol, side: pos.side === 'long' ? 'Sell' : 'Buy', orderType: 'Limit',
            qty: this.fmtQty(pos.symbol, qty), price: this.fmtPx(pos.symbol, lv.tp1Price), timeInForce: 'GTC',
            reduceOnly: true, positionIdx: this.idx(pos.side), orderLinkId: uid('dftp1')
          });
          if (r.ok) { m.tp1Price = roundTick(lv.tp1Price, a.tick); m.tp1Qty = qty; this.ctx.log(`[LIVE] TP1 ${pos.symbol}: ${qty} @ ${m.tp1Price} placed (reduce-only)`, 'cyan'); }
          else this.ctx.log(`[LIVE] TP1 order failed: ${r.error}`, 'err');
          this.saveMeta();
        }
      }
      if (m.tp1Placed && m.tp1Qty && m.mgmt.beAfterTp1 && !m.beDone && pos.qty < origQty - a.qtyStep / 2) {
        m.beDone = true;
        this.saveMeta();
        const ok = await this.setStops(pos.symbol, pos.side, pos.entry, pos.tp);
        if (ok) { this.ctx.log(`[LIVE] TP1 filled on ${pos.symbol} → stop moved to break-even ${pos.entry}`, 'ok'); this.ctx.event?.('partial', `[LIVE] TP1 hit on ${pos.symbol}, stop at break-even`); }
      }
      if (lv.trailDist !== null && !m.trailSet) {
        m.trailSet = true;
        this.saveMeta();
        const r = await this.req('POST', '/v5/position/trading-stop', {
          category: 'linear', symbol: pos.symbol, positionIdx: this.idx(pos.side), tpslMode: 'Full',
          trailingStop: this.fmtPx(pos.symbol, lv.trailDist), activePrice: this.fmtPx(pos.symbol, lv.trailAct!)
        });
        if (r.ok) this.ctx.log(`[LIVE] Trailing stop ${lv.trailDist.toFixed(4)} set on ${pos.symbol}, activates at ${this.fmtPx(pos.symbol, lv.trailAct!)}`, 'cyan');
        else this.ctx.log(`[LIVE] Trailing stop failed: ${r.error}`, 'err');
      }
    } finally {
      this.busy.delete(key);
    }
  }

  private async recordClose(prev: Position): Promise<void> {
    const key = posKey(prev.symbol, prev.side);
    const r = await this.req('GET', '/v5/position/closed-pnl', { category: 'linear', symbol: prev.symbol, startTime: prev.entryTs - 60_000, limit: 50 });
    // closing side is opposite to the position side
    const closeSide = prev.side === 'long' ? 'Sell' : 'Buy';
    const rows: any[] = r.ok ? (r.result?.list ?? []).filter((x: any) => !x.side || x.side === closeSide) : [];
    let pnl = 0, qty = 0, exitVal = 0;
    for (const x of rows) { pnl += Number(x.closedPnl) || 0; const q = Number(x.closedSize) || 0; qty += q; exitVal += (Number(x.avgExitPrice) || 0) * q; }
    const exit = qty > 0 ? exitVal / qty : prev.entry;
    const tick = this.ctx.asset(prev.symbol).tick;
    const m = this.meta[key];
    let reason = 'Closed on exchange';
    if (prev.sl !== null && Math.abs(exit - prev.sl) <= tick * 3) reason = prev.sl === prev.entry ? 'Break-even' : 'Stop Loss';
    else if (prev.tp !== null && Math.abs(exit - prev.tp) <= tick * 3) reason = 'Take Profit';
    if (m?.beDone) reason = `TP1 + ${reason}`;
    this.realizedSession += pnl;
    this.ctx.record({
      id: Date.now() + Math.random(), symbol: prev.symbol, side: prev.side, qty: qty || prev.origQty, entry: prev.entry, exit, pnl,
      rMult: prev.riskUsd ? pnl / prev.riskUsd : null, reason, setupTag: prev.setupTag,
      entryTs: prev.entryTs, exitTs: Date.now(), note: rows.length ? '' : 'P&L unavailable from exchange', mode: 'live'
    });
    delete this.meta[key];
    this.saveMeta();
    this.ctx.chime(pnl >= 0 ? 880 : 320, 0.1);
    const msg = `[LIVE] ${prev.symbol} ${prev.side} closed (${reason}) ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT`;
    this.ctx.log(msg, pnl >= 0 ? 'ok' : 'err');
    this.ctx.event?.('close', msg);
    this.ctx.changed();
  }

  private applyOrders(list: any[]): void {
    for (const o of list) {
      if (o.category && o.category !== 'linear') continue;
      const id = String(o.orderId);
      const i = this.orders.findIndex((x) => x.id === id);
      const working = ['New', 'PartiallyFilled'].includes(o.orderStatus) && o.orderType === 'Limit' && !o.stopOrderType && !o.reduceOnly;
      if (!working) { if (i >= 0) this.orders.splice(i, 1); continue; }
      const side: Side = o.side === 'Buy' ? 'long' : 'short';
      const order: WorkingOrder = {
        id, symbol: o.symbol, side, price: Number(o.price), qty: Number(o.leavesQty || o.qty),
        sl: Number(o.stopLoss) || null, tp: Number(o.takeProfit) || null,
        riskUsd: null, setupTag: this.meta[posKey(o.symbol, side)]?.setupTag ?? '', mode: 'live'
      };
      if (i >= 0) this.orders[i] = order; else this.orders.push(order);
    }
  }

  balance() { return this.walletEquity; }
  realized() { return this.realizedSession; }

  equity(last: (s: string) => number | undefined): number {
    let adj = 0;
    for (const p of this.positions.values()) {
      const px = last(p.symbol);
      if (px !== undefined && p.exchUpnl !== undefined) adj += unrealized(p, px) - p.exchUpnl;
    }
    return this.walletEquity + adj;
  }

  private fmtQty(symbol: string, qty: number) { const a = this.ctx.asset(symbol); return floorStep(qty, a.qtyStep).toFixed(decimalsForStep(a.qtyStep)); }
  private fmtPx(symbol: string, px: number) { const a = this.ctx.asset(symbol); return roundTick(px, a.tick).toFixed(decimalsForStep(a.tick)); }

  private preflight(req: OrderRequest): string | null {
    if (!this.ready) return 'Live account not connected';
    const a = this.ctx.asset(req.symbol);
    if (a.category !== 'linear') return 'Live trading supports USDT perpetuals only';
    if (!a.verified) return 'Instrument rules (tick/qty step) not loaded from Bybit yet';
    const q = floorStep(req.qty, a.qtyStep);
    if (q <= 0 || q < a.minQty) return `Qty ${q} below minimum ${a.minQty}`;
    if (!this.hedge && this.positions.has(posKey(req.symbol, req.side === 'long' ? 'short' : 'long'))) return 'Opposite position open — flatten it first (or enable hedge mode)';
    return null;
  }

  private async create(req: OrderRequest, type: 'Market' | 'Limit', price?: number): Promise<boolean> {
    const err = this.preflight(req);
    if (err) { this.ctx.toast(err); this.ctx.log(`[LIVE] Order blocked: ${err}`, 'err'); return false; }
    const basis = type === 'Limit' && price !== undefined ? price : req.refPrice;
    const { sl, tp } = resolveStops(req, basis);
    const params: Record<string, unknown> = {
      category: 'linear', symbol: req.symbol, side: req.side === 'long' ? 'Buy' : 'Sell',
      orderType: type, qty: this.fmtQty(req.symbol, req.qty), positionIdx: this.idx(req.side),
      tpslMode: 'Full', stopLoss: this.fmtPx(req.symbol, sl), takeProfit: this.fmtPx(req.symbol, tp),
      slTriggerBy: 'MarkPrice', tpTriggerBy: 'LastPrice', orderLinkId: uid('df')
    };
    if (type === 'Limit') { params.price = this.fmtPx(req.symbol, price!); params.timeInForce = 'GTC'; }
    const key = posKey(req.symbol, req.side);
    if (!this.positions.has(key)) {
      this.meta[key] = { riskUsd: req.riskUsd, riskDist: Math.abs(basis - sl), setupTag: req.setupTag, entryTs: Date.now(), mgmt: req.mgmt ?? NO_MGMT };
      this.saveMeta();
    }
    const r = await this.req('POST', '/v5/order/create', params);
    if (!r.ok) {
      this.ctx.toast(`Bybit rejected: ${r.error}`);
      this.ctx.log(`[LIVE] ${type} ${req.side} ${params.qty} ${req.symbol} rejected: ${r.error}`, 'err');
      return false;
    }
    this.ctx.log(`[LIVE] ${type} ${req.side.toUpperCase()} ${params.qty} ${req.symbol} sent (SL ${params.stopLoss} / TP ${params.takeProfit})`, 'ok');
    return true;
  }

  market(req: OrderRequest) { return this.create(req, 'Market'); }
  limit(req: OrderRequest, price: number) { return this.create(req, 'Limit', price); }

  async cancel(orderId: string): Promise<boolean> {
    const o = this.orders.find((x) => x.id === orderId);
    if (!o) return false;
    const r = await this.req('POST', '/v5/order/cancel', { category: 'linear', symbol: o.symbol, orderId });
    if (!r.ok) { this.ctx.toast(`Cancel failed: ${r.error}`); return false; }
    return true;
  }

  async amend(orderId: string, price: number): Promise<boolean> {
    const o = this.orders.find((x) => x.id === orderId);
    if (!o) return false;
    const params: Record<string, unknown> = { category: 'linear', symbol: o.symbol, orderId, price: this.fmtPx(o.symbol, price) };
    // keep attached stops at the same distance from the new price
    const d = price - o.price;
    if (o.sl !== null) params.stopLoss = this.fmtPx(o.symbol, o.sl + d);
    if (o.tp !== null) params.takeProfit = this.fmtPx(o.symbol, o.tp + d);
    const r = await this.req('POST', '/v5/order/amend', params);
    if (!r.ok) { this.ctx.toast(`Amend failed: ${r.error}`); return false; }
    return true;
  }

  async setStops(symbol: string, side: Side, sl: number | null, tp: number | null): Promise<boolean> {
    if (!this.positions.has(posKey(symbol, side))) return false;
    const r = await this.req('POST', '/v5/position/trading-stop', {
      category: 'linear', symbol, positionIdx: this.idx(side), tpslMode: 'Full',
      stopLoss: sl === null ? '0' : this.fmtPx(symbol, sl),
      takeProfit: tp === null ? '0' : this.fmtPx(symbol, tp),
      slTriggerBy: 'MarkPrice', tpTriggerBy: 'LastPrice'
    });
    if (!r.ok) { this.ctx.toast(`SL/TP update failed: ${r.error}`); this.ctx.log(`[LIVE] SL/TP update failed: ${r.error}`, 'err'); return false; }
    this.ctx.log(`[LIVE] ${symbol} ${side} stops → SL ${sl ?? '—'} / TP ${tp ?? '—'}`, 'cyan');
    return true;
  }

  async flatten(symbol: string): Promise<boolean> {
    if (!this.ready) { this.ctx.toast('Live account not connected'); return false; }
    const c = await this.req('POST', '/v5/order/cancel-all', { category: 'linear', symbol });
    if (!c.ok) this.ctx.log(`[LIVE] cancel-all failed: ${c.error}`, 'err');
    let ok = c.ok;
    for (const p of [...this.positions.values()]) {
      if (p.symbol !== symbol) continue;
      const r = await this.req('POST', '/v5/order/create', {
        category: 'linear', symbol, side: p.side === 'long' ? 'Sell' : 'Buy', orderType: 'Market',
        qty: this.fmtQty(symbol, p.qty), reduceOnly: true, positionIdx: this.idx(p.side), orderLinkId: uid('dfx')
      });
      if (!r.ok) { ok = false; this.ctx.toast(`Flatten failed: ${r.error}`); this.ctx.log(`[LIVE] FLATTEN FAILED ${symbol} ${p.side}: ${r.error}`, 'err'); }
      else { ok = true; this.ctx.log(`[LIVE] Flatten ${symbol} ${p.side} sent`, 'amber'); }
    }
    return ok;
  }

  onPrice(symbol: string, price: number): void {
    for (const p of this.positions.values()) {
      if (p.symbol !== symbol) continue;
      p.peak = p.side === 'long' ? Math.max(p.peak, price) : Math.min(p.peak, price);
      const u = unrealized(p, price);
      p.mfe = Math.max(p.mfe, u);
      p.mae = Math.min(p.mae, u);
    }
  }
}
