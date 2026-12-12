export type Category = 'linear' | 'spot' | 'sim';
export type Side = 'long' | 'short';
export type Dir = 'bull' | 'bear';
export type BarType = 'time' | 'tick' | 'range' | 'volume';
export type FeedEnv = 'sim' | 'demo' | 'mainnet';
export type ExecMode = 'paper' | 'live' | 'replay';
export type ChartStyle = 'footprint' | 'candles' | 'hollow';

export interface Level { price: number; bid: number; ask: number; }

/** Minimal bar shape used by the analysis engine and the scanner worker. */
export interface OHLCBar {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  vol: number;
  delta: number;
  /** true only when delta comes from real trade prints; kline-derived delta is an estimate */
  deltaReal: boolean;
}

export interface Bar extends OHLCBar {
  maxDelta: number;
  minDelta: number;
  cvdOpen: number;
  cvdClose: number;
  cvdHigh: number;
  cvdLow: number;
  pocIdx: number;
  pocVol: number;
  ticks: number;
  levels: Map<number, Level>;
}

export interface Asset {
  symbol: string;
  category: Category;
  price: number;
  tick: number;
  qtyStep: number;
  minQty: number;
  maxMktQty?: number;
  turnover24h?: number;
  chg24hPct?: number;
  /** true once tick/qty rules came from Bybit's instruments-info (required for live orders) */
  verified?: boolean;
}

export interface Trade { ts: number; price: number; size: number; isBuy: boolean; }

export interface TradeMgmt {
  /** take a partial profit at this R multiple (null = off) */
  tp1R: number | null;
  /** % of the position closed at TP1 */
  tp1Pct: number;
  /** move the stop to entry once TP1 fills */
  beAfterTp1: boolean;
  /** trailing stop distance in R (null = off) */
  trailR: number | null;
  /** start trailing once price is this many R in profit */
  trailActR: number;
}

export interface Position {
  symbol: string;
  side: Side;
  qty: number;
  entry: number;
  sl: number | null;
  tp: number | null;
  riskUsd: number | null;
  setupTag: string;
  entryTs: number;
  mfe: number;
  mae: number;
  mode: ExecMode;
  /** size when opened (before partials) */
  origQty: number;
  /** |entry − initial stop| in price units: 1R */
  riskDist: number;
  /** P&L already banked from partial closes */
  realizedPartial: number;
  /** Σ price × qty of partial exits (for the average exit price) */
  exitValue: number;
  tp1: { price: number; qty: number; done: boolean } | null;
  trail: { actPrice: number; dist: number; active: boolean } | null;
  /** best price since entry (for trailing) */
  peak: number;
  /** exchange unrealised P&L (live only) */
  exchUpnl?: number;
}

export interface WorkingOrder {
  id: string;
  symbol: string;
  side: Side;
  price: number;
  qty: number;
  sl: number | null;
  tp: number | null;
  riskUsd: number | null;
  setupTag: string;
  mode: ExecMode;
  mgmt?: TradeMgmt;
}

export interface JournalEntry {
  id: number;
  symbol: string;
  side: Side;
  qty: number;
  entry: number;
  exit: number;
  pnl: number;
  rMult: number | null;
  reason: string;
  setupTag: string;
  entryTs: number;
  exitTs: number;
  note: string;
  mode: ExecMode;
}

export interface PriceAlert { id: string; symbol: string; price: number; above: boolean; triggered: boolean; }

export type DrawingType = 'trendline' | 'hline' | 'fib' | 'rect' | 'frvp' | 'measure';
export interface Drawing {
  id: string;
  type: DrawingType;
  /** anchors are UTC timestamps so drawings survive timeframe switches */
  t1: number;
  t2: number;
  p1: number;
  p2: number;
}
