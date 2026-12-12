import { bridge } from '../core/bridge';
import type { Asset, Category } from '../core/types';
import type { KlineRow } from './bars';

/** Optional proxy prefix for browser (non-desktop) use only. The desktop app never needs it. */
let browserProxy = '';
export function setBrowserProxy(p: string) { browserProxy = p.trim().replace(/\/$/, ''); }

export async function publicGet<T = any>(path: string, query: Record<string, unknown>): Promise<T> {
  if (bridge) {
    const r = await bridge.publicGet(path, query);
    if (!r.ok) throw new Error(r.error || 'request failed');
    return r.result as T;
  }
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
  const url = `https://api.bybit.com${path}?${qs}`;
  const res = await fetch(browserProxy ? `${browserProxy}/${url}` : url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  if (json.retCode !== 0) throw new Error(json.retMsg || 'retCode ' + json.retCode);
  return json.result as T;
}

/** Retry wrapper with backoff for rate limits (HTTP 429 / retCode 10006 / 10018). */
export async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (err) {
      lastErr = err;
      const msg = String((err as Error).message || '');
      const rateLimited = /429|10006|10018|too many|rate/i.test(msg);
      if (!rateLimited && i > 0) break;
      await new Promise((r) => setTimeout(r, 400 * 2 ** i));
    }
  }
  throw lastErr;
}

export async function fetchKlines(symbol: string, category: Category, interval: string, limit = 200): Promise<KlineRow[]> {
  const r = await withRetry(() => publicGet<{ list: KlineRow[] }>('/v5/market/kline', { category, symbol, interval, limit }));
  if (!Array.isArray(r.list) || !r.list.length) throw new Error('empty kline list');
  return r.list;
}

/** All trading instruments for a category, following the pagination cursor. */
export async function fetchInstruments(category: 'linear' | 'spot'): Promise<Asset[]> {
  const out: Asset[] = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const q: Record<string, unknown> = { category, limit: 1000 };
    if (cursor) q.cursor = cursor;
    const r = await publicGet<{ list: any[]; nextPageCursor?: string }>('/v5/market/instruments-info', q);
    for (const x of r.list || []) {
      if (x.status !== 'Trading') continue;
      if (category === 'linear' && x.quoteCoin !== 'USDT') continue;
      if (category === 'linear' && x.contractType && x.contractType !== 'LinearPerpetual') continue;
      const lot = x.lotSizeFilter || {};
      out.push({
        symbol: x.symbol,
        category,
        price: 0,
        tick: Number(x.priceFilter?.tickSize) || 0.01,
        qtyStep: Number(lot.qtyStep ?? lot.basePrecision) || 0.001,
        minQty: Number(lot.minOrderQty) || 0,
        maxMktQty: Number(lot.maxMktOrderQty ?? lot.maxOrderQty) || undefined,
        verified: true
      });
    }
    cursor = r.nextPageCursor || '';
    if (!cursor) break;
  }
  return out;
}

export interface TickerRow { symbol: string; lastPrice: number; turnover24h: number; chg24hPct: number; }

export async function fetchTickers(category: 'linear' | 'spot'): Promise<TickerRow[]> {
  const r = await publicGet<{ list: any[] }>('/v5/market/tickers', { category });
  return (r.list || []).map((t) => ({
    symbol: t.symbol,
    lastPrice: Number(t.lastPrice) || 0,
    turnover24h: Number(t.turnover24h) || 0,
    chg24hPct: (Number(t.price24hPcnt) || 0) * 100
  }));
}

export interface PublicStreamHandlers {
  onTrade(price: number, size: number, isBuy: boolean, ts: number): void;
  onBook(msg: any): void;
  onStatus(status: 'connecting' | 'live' | 'closed' | 'error', detail?: string): void;
}

/** Public market stream with heartbeat and backoff reconnect. Demo accounts use mainnet market data. */
export class PublicStream {
  private ws: WebSocket | null = null;
  private ping: number | null = null;
  private retry: number | null = null;
  private attempts = 0;
  private stopped = true;

  constructor(private category: 'linear' | 'spot', private symbol: string, private h: PublicStreamHandlers, private opts: { orderbook: boolean } = { orderbook: true }) {}

  start(): void { this.stopped = false; this.open(); }

  stop(): void {
    this.stopped = true;
    if (this.ping) clearInterval(this.ping);
    if (this.retry) clearTimeout(this.retry);
    this.ping = null; this.retry = null;
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }

  private open(): void {
    this.h.onStatus('connecting');
    const ws = new WebSocket(`wss://stream.bybit.com/v5/public/${this.category}`);
    this.ws = ws;
    ws.onopen = () => {
      this.attempts = 0;
      ws.send(JSON.stringify({ op: 'subscribe', args: this.opts.orderbook ? [`publicTrade.${this.symbol}`, `orderbook.50.${this.symbol}`] : [`publicTrade.${this.symbol}`] }));
      this.ping = window.setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ op: 'ping' })); }, 20_000);
      this.h.onStatus('live');
    };
    ws.onmessage = (ev) => {
      let msg: any;
      try { msg = JSON.parse(ev.data); } catch { return; }
      const topic: string | undefined = msg.topic;
      if (!topic) return;
      if (topic.startsWith('publicTrade.') && Array.isArray(msg.data)) {
        for (const t of msg.data) this.h.onTrade(Number(t.p), Number(t.v), t.S === 'Buy', Number(t.T) || Date.now());
      } else if (topic.startsWith('orderbook.')) {
        this.h.onBook(msg);
      }
    };
    ws.onerror = () => this.h.onStatus('error');
    ws.onclose = () => {
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      if (this.stopped) return;
      const delay = Math.min(30_000, 1000 * 2 ** this.attempts++);
      this.h.onStatus('closed', `reconnecting in ${Math.round(delay / 1000)}s`);
      this.retry = window.setTimeout(() => this.open(), delay);
    };
  }
}

export interface TickerInfo { symbol: string; lastPrice: number; fundingRate: number | null; nextFundingTime: number | null; openInterest: number | null; openInterestValue: number | null; turnover24h: number; chg24hPct: number; }

export async function fetchTickerInfo(category: 'linear' | 'spot', symbol?: string): Promise<TickerInfo[]> {
  const q: Record<string, unknown> = { category };
  if (symbol) q.symbol = symbol;
  const r = await publicGet<{ list: any[] }>('/v5/market/tickers', q);
  const num = (v: unknown) => (v === undefined || v === '' ? null : Number(v));
  return (r.list || []).map((t) => ({
    symbol: t.symbol, lastPrice: Number(t.lastPrice) || 0,
    fundingRate: num(t.fundingRate), nextFundingTime: num(t.nextFundingTime),
    openInterest: num(t.openInterest), openInterestValue: num(t.openInterestValue),
    turnover24h: Number(t.turnover24h) || 0, chg24hPct: (Number(t.price24hPcnt) || 0) * 100
  }));
}

const OI_INTERVAL: Record<string, string> = { '1m': '5min', '5m': '5min', '15m': '15min', '1H': '1h', '4H': '4h' };

/** Open-interest history (oldest first). */
export async function fetchOpenInterest(symbol: string, tf: string, limit = 200): Promise<{ ts: number; oi: number }[]> {
  const r = await withRetry(() => publicGet<{ list: any[] }>('/v5/market/open-interest', { category: 'linear', symbol, intervalTime: OI_INTERVAL[tf] ?? '5min', limit }));
  return (r.list || []).map((x) => ({ ts: Number(x.timestamp), oi: Number(x.openInterest) })).reverse();
}
