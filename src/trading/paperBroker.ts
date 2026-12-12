import type { ExecMode, Position, Side, WorkingOrder } from '../core/types';
import { floorStep, roundTick, uid } from '../core/util';
import { Broker, BrokerContext, mgmtLevels, NO_MGMT, OrderRequest, posKey, resolveStops, unrealized } from './broker';

interface PaperState { balance: number; realized: number; }

/**
 * Simulated broker for PAPER and REPLAY (separate accounts).
 * Supports one-way and hedge positions, partial take-profit, break-even after TP1 and trailing stops.
 */
export class PaperBroker implements Broker {
  readonly positions = new Map<string, Position>();
  readonly orders: WorkingOrder[] = [];
  hedge = false;
  private st: PaperState;

  constructor(readonly mode: ExecMode, private ctx: BrokerContext, private storageKey: string | null, startBalance = 100_000) {
    this.st = { balance: startBalance, realized: 0 };
    if (storageKey) {
      try { const raw = localStorage.getItem(storageKey); if (raw) this.st = { ...this.st, ...JSON.parse(raw) }; } catch { /* ignore */ }
    }
  }

  private persist() { if (this.storageKey) try { localStorage.setItem(this.storageKey, JSON.stringify(this.st)); } catch { /* ignore */ } }

  resetAccount(balance = 100_000): void {
    this.st = { balance, realized: 0 };
    this.positions.clear();
    this.orders.length = 0;
    this.persist();
    this.ctx.changed();
  }

  balance() { return this.st.balance; }
  realized() { return this.st.realized; }

  equity(last: (s: string) => number | undefined): number {
    let u = 0;
    for (const p of this.positions.values()) { const px = last(p.symbol); if (px !== undefined) u += unrealized(p, px); }
    return this.st.balance + u;
  }

  private tag() { return `[${this.mode.toUpperCase()}]`; }

  private open(req: OrderRequest, fill: number): void {
    const a = this.ctx.asset(req.symbol);
    const tick = a.tick;
    if (!this.hedge) {
      const opp = this.positions.get(posKey(req.symbol, req.side === 'long' ? 'short' : 'long'));
      if (opp) this.close(opp, fill, 'Reverse');
    }
    const { sl, tp } = resolveStops(req, fill);
    const riskDist = Math.abs(fill - sl);
    const m = req.mgmt ?? NO_MGMT;
    const lv = mgmtLevels(req.side, fill, riskDist, m);
    const tp1Qty = lv.tp1Price !== null ? floorStep(req.qty * (m.tp1Pct / 100), a.qtyStep) : 0;
    this.positions.set(posKey(req.symbol, req.side), {
      symbol: req.symbol, side: req.side, qty: req.qty, entry: fill,
      sl: roundTick(sl, tick), tp: roundTick(tp, tick),
      riskUsd: riskDist * req.qty, setupTag: req.setupTag, entryTs: Date.now(), mfe: 0, mae: 0, mode: this.mode,
      origQty: req.qty, riskDist, realizedPartial: 0, exitValue: 0,
      tp1: lv.tp1Price !== null && tp1Qty > 0 && tp1Qty < req.qty ? { price: roundTick(lv.tp1Price, tick), qty: tp1Qty, done: false } : null,
      trail: lv.trailDist !== null ? { actPrice: lv.trailAct!, dist: lv.trailDist, active: false } : null,
      peak: fill
    });
    this.ctx.chime(req.side === 'long' ? 780 : 520, 0.08);
    this.ctx.log(`${this.tag()} FILLED ${req.side.toUpperCase()} ${req.qty} ${req.symbol} @ ${fill}`, 'ok');
    this.ctx.event?.('fill', `${this.tag()} ${req.side.toUpperCase()} ${req.qty} ${req.symbol} @ ${fill}`);
  }

  close(p: Position, exit: number, reason: string): void {
    const rem = unrealized(p, exit);
    const total = p.realizedPartial + rem;
    this.st.balance += rem;
    this.st.realized += rem;
    this.positions.delete(posKey(p.symbol, p.side));
    this.persist();
    const avgExit = p.origQty > 0 ? (p.exitValue + exit * p.qty) / p.origQty : exit;
    const why = p.tp1?.done ? `TP1 + ${reason}` : reason;
    this.ctx.record({
      id: Date.now() + Math.random(), symbol: p.symbol, side: p.side, qty: p.origQty, entry: p.entry, exit: avgExit, pnl: total,
      rMult: p.riskUsd ? total / p.riskUsd : null, reason: why, setupTag: p.setupTag,
      entryTs: p.entryTs, exitTs: Date.now(), note: '', mode: this.mode
    });
    this.ctx.chime(total >= 0 ? 880 : 320, 0.1);
    const msg = `${this.tag()} CLOSED ${p.side.toUpperCase()} ${p.symbol} (${why}) ${total >= 0 ? '+' : ''}${total.toFixed(2)}${p.riskUsd ? ` (${(total / p.riskUsd).toFixed(2)}R)` : ''}`;
    this.ctx.log(msg, total >= 0 ? 'ok' : 'err');
    this.ctx.event?.('close', msg);
  }

  private partial(p: Position, price: number): void {
    if (!p.tp1) return;
    const qty = Math.min(p.tp1.qty, p.qty);
    const pnl = (price - p.entry) * qty * (p.side === 'long' ? 1 : -1);
    this.st.balance += pnl;
    this.st.realized += pnl;
    p.realizedPartial += pnl;
    p.exitValue += price * qty;
    p.qty = Number((p.qty - qty).toFixed(10));
    p.tp1.done = true;
    if (this.positions.get(posKey(p.symbol, p.side)) && p.sl !== null) {
      // move to break-even only if that tightens the stop
      const better = p.side === 'long' ? p.entry > p.sl : p.entry < p.sl;
      if (better) p.sl = p.entry;
    }
    this.persist();
    const msg = `${this.tag()} TP1 ${p.symbol}: closed ${qty} @ ${price} (+${pnl.toFixed(2)}), stop → break-even`;
    this.ctx.log(msg, 'ok');
    this.ctx.event?.('partial', msg);
    this.ctx.chime(820, 0.08);
  }

  async market(req: OrderRequest): Promise<boolean> {
    if (this.positions.has(posKey(req.symbol, req.side))) { this.ctx.toast('Position already open in that direction'); return false; }
    this.open(req, req.refPrice);
    this.ctx.changed();
    return true;
  }

  async limit(req: OrderRequest, price: number): Promise<boolean> {
    const tick = this.ctx.asset(req.symbol).tick;
    const { sl, tp } = resolveStops(req, price);
    this.orders.push({
      id: uid('LMT'), symbol: req.symbol, side: req.side, price, qty: req.qty,
      sl: roundTick(sl, tick), tp: roundTick(tp, tick), riskUsd: req.riskUsd, setupTag: req.setupTag, mode: this.mode, mgmt: req.mgmt
    });
    this.ctx.log(`${this.tag()} LIMIT ${req.side.toUpperCase()} ${req.qty} ${req.symbol} @ ${price}`, 'cyan');
    this.ctx.changed();
    return true;
  }

  async cancel(orderId: string): Promise<boolean> {
    const i = this.orders.findIndex((o) => o.id === orderId);
    if (i < 0) return false;
    this.orders.splice(i, 1);
    this.ctx.changed();
    return true;
  }

  async amend(orderId: string, price: number): Promise<boolean> {
    const o = this.orders.find((x) => x.id === orderId);
    if (!o) return false;
    const d = price - o.price; // keep the same stop/target distances
    o.price = price;
    if (o.sl !== null) o.sl += d;
    if (o.tp !== null) o.tp += d;
    this.ctx.changed();
    return true;
  }

  async setStops(symbol: string, side: Side, sl: number | null, tp: number | null): Promise<boolean> {
    const p = this.positions.get(posKey(symbol, side));
    if (!p) return false;
    p.sl = sl; p.tp = tp;
    this.ctx.changed();
    return true;
  }

  async flatten(symbol: string, price: number): Promise<boolean> {
    for (let i = this.orders.length - 1; i >= 0; i--) if (this.orders[i].symbol === symbol) this.orders.splice(i, 1);
    for (const p of [...this.positions.values()]) if (p.symbol === symbol) this.close(p, price, 'Flatten');
    this.ctx.changed();
    return true;
  }

  onPrice(symbol: string, price: number): void {
    let changed = false;
    for (let i = this.orders.length - 1; i >= 0; i--) {
      const o = this.orders[i];
      if (o.symbol !== symbol) continue;
      if ((o.side === 'long' && price <= o.price) || (o.side === 'short' && price >= o.price)) {
        this.orders.splice(i, 1);
        if (this.positions.has(posKey(symbol, o.side))) {
          this.ctx.log(`${this.tag()} Limit @ ${o.price} skipped — position already open`, 'amber');
        } else {
          this.open({ symbol, side: o.side, qty: o.qty, slDist: 0, tpDist: 0, sl: o.sl ?? undefined, tp: o.tp ?? undefined,
            riskUsd: o.riskUsd ?? 0, setupTag: o.setupTag, refPrice: o.price, mgmt: o.mgmt ?? NO_MGMT }, o.price);
        }
        changed = true;
      }
    }
    for (const p of [...this.positions.values()]) {
      if (p.symbol !== symbol) continue;
      const long = p.side === 'long';
      const tick = this.ctx.asset(symbol).tick;
      p.peak = long ? Math.max(p.peak, price) : Math.min(p.peak, price);
      const u = unrealized(p, price);
      p.mfe = Math.max(p.mfe, u + p.realizedPartial);
      p.mae = Math.min(p.mae, u + p.realizedPartial);

      if (p.tp1 && !p.tp1.done && (long ? price >= p.tp1.price : price <= p.tp1.price)) { this.partial(p, p.tp1.price); changed = true; }
      if (p.trail) {
        if (!p.trail.active && (long ? price >= p.trail.actPrice : price <= p.trail.actPrice)) {
          p.trail.active = true;
          this.ctx.log(`${this.tag()} Trailing stop active on ${symbol}`, 'cyan');
        }
        if (p.trail.active) {
          const cand = roundTick(long ? p.peak - p.trail.dist : p.peak + p.trail.dist, tick);
          if (p.sl === null || (long ? cand > p.sl : cand < p.sl)) { p.sl = cand; changed = true; }
        }
      }
      if (long) {
        if (p.sl !== null && price <= p.sl) { this.close(p, p.sl, p.trail?.active ? 'Trailing stop' : p.sl === p.entry ? 'Break-even' : 'Stop Loss'); changed = true; }
        else if (p.tp !== null && price >= p.tp) { this.close(p, p.tp, 'Take Profit'); changed = true; }
      } else {
        if (p.sl !== null && price >= p.sl) { this.close(p, p.sl, p.trail?.active ? 'Trailing stop' : p.sl === p.entry ? 'Break-even' : 'Stop Loss'); changed = true; }
        else if (p.tp !== null && price <= p.tp) { this.close(p, p.tp, 'Take Profit'); changed = true; }
      }
    }
    if (changed) this.ctx.changed();
  }
}
