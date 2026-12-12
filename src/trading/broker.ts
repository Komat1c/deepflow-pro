import type { Asset, ExecMode, JournalEntry, Position, Side, TradeMgmt, WorkingOrder } from '../core/types';

export interface OrderRequest {
  symbol: string;
  side: Side;
  qty: number;
  /** stop distance in price units (from the sizer) — used when sl/tp are not given */
  slDist: number;
  tpDist: number;
  /** absolute stop / target (drag-to-place ticket); override the distances */
  sl?: number;
  tp?: number;
  riskUsd: number;
  setupTag: string;
  /** reference price for market orders */
  refPrice: number;
  mgmt: TradeMgmt;
}

export interface BrokerContext {
  asset(symbol: string): Asset;
  log(msg: string, tone?: 'ok' | 'err' | 'amber' | 'cyan' | 'dim'): void;
  toast(msg: string): void;
  chime(freq: number, dur: number): void;
  changed(): void;
  record(entry: JournalEntry): void;
  /** optional hook for notifications on fills / closes */
  event?(kind: 'fill' | 'close' | 'partial', text: string): void;
}

export interface Broker {
  readonly mode: ExecMode;
  /** keyed by posKey(symbol, side) */
  readonly positions: Map<string, Position>;
  readonly orders: WorkingOrder[];
  hedge: boolean;
  equity(lastPrices: (symbol: string) => number | undefined): number;
  balance(): number;
  realized(): number;
  market(req: OrderRequest): Promise<boolean>;
  limit(req: OrderRequest, price: number): Promise<boolean>;
  cancel(orderId: string): Promise<boolean>;
  amend(orderId: string, price: number): Promise<boolean>;
  setStops(symbol: string, side: Side, sl: number | null, tp: number | null): Promise<boolean>;
  flatten(symbol: string, price: number): Promise<boolean>;
  onPrice(symbol: string, price: number): void;
}

export const NO_MGMT: TradeMgmt = { tp1R: null, tp1Pct: 50, beAfterTp1: true, trailR: null, trailActR: 1 };

export const posKey = (symbol: string, side: Side) => `${symbol}:${side}`;

export function positionsOf(b: Broker, symbol: string): Position[] {
  return [...b.positions.values()].filter((p) => p.symbol === symbol);
}

export function unrealized(pos: Position, price: number): number {
  return (price - pos.entry) * pos.qty * (pos.side === 'long' ? 1 : -1);
}

export function stopsFor(side: Side, entry: number, slDist: number, tpDist: number) {
  return side === 'long' ? { sl: entry - slDist, tp: entry + tpDist } : { sl: entry + slDist, tp: entry - tpDist };
}

/** Resolve the absolute SL/TP for an order filled/placed at `entry`. */
export function resolveStops(req: OrderRequest, entry: number) {
  const d = stopsFor(req.side, entry, req.slDist, req.tpDist);
  return { sl: req.sl ?? d.sl, tp: req.tp ?? d.tp };
}

/** Prices for TP1 and trailing derived from 1R = |entry − stop|. */
export function mgmtLevels(side: Side, entry: number, riskDist: number, m: TradeMgmt) {
  const dir = side === 'long' ? 1 : -1;
  return {
    tp1Price: m.tp1R ? entry + dir * m.tp1R * riskDist : null,
    trailDist: m.trailR ? m.trailR * riskDist : null,
    trailAct: m.trailR ? entry + dir * m.trailActR * riskDist : null
  };
}
