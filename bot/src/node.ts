/**
 * Node/Termux plumbing for the bot: file storage, a localStorage shim for the shared brokers,
 * the Bybit bridge (signing with node:crypto) and the market-data source.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DeepflowBridge, LiveEvent } from '../../src/core/bridge';
import { BYBIT_PRIVATE_WS, BYBIT_REST, checkSignedRequest, toQuery } from '../../src/core/bybitPolicy';
import type { Asset, OHLCBar } from '../../src/core/types';
import { BYBIT_INTERVAL, klinesToBars, TF_MS } from '../../src/data/bars';
import { fetchInstruments, fetchKlines, fetchOpenInterest, fetchTickerInfo } from '../../src/data/bybitPublic';
import type { DataSource, Store } from '../../src/bot/engine';

// ------------------------------------------------------------------ files
export function writeJsonAtomic(file: string, value: unknown, mode = 0o600) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode });
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function fileStore(dir: string): Store {
  return {
    load: (name, fallback) => readJson(path.join(dir, `${name}.json`), fallback),
    save: (name, value) => writeJsonAtomic(path.join(dir, `${name}.json`), value)
  };
}

/** The shared PaperBroker/LiveBroker persist small bits via localStorage; back it with a file. */
export function installLocalStorage(dir: string) {
  const file = path.join(dir, 'storage.json');
  const data: Record<string, string> = readJson(file, {});
  let t: ReturnType<typeof setTimeout> | null = null;
  const flush = () => { t = null; writeJsonAtomic(file, data); };
  (globalThis as any).localStorage = {
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = String(v); if (!t) t = setTimeout(flush, 250); },
    removeItem: (k: string) => { delete data[k]; if (!t) t = setTimeout(flush, 250); }
  };
  return () => { if (t) { clearTimeout(t); flush(); } };
}

// ------------------------------------------------------------------ logging
export function makeLogger(dir: string) {
  const file = path.join(dir, 'bot.log');
  return (level: string, msg: string) => {
    const line = `${new Date().toISOString()} [${level.toUpperCase().padEnd(5)}] ${msg}`;
    console.log(line);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 5_000_000) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, line + '\n');
    } catch { /* never crash on logging */ }
  };
}

// ------------------------------------------------------------------ Bybit bridge (signed REST + private WS)
const hmac = (secret: string, msg: string) => crypto.createHmac('sha256', secret).update(msg).digest('hex');

export function nodeBridge(env: 'demo' | 'mainnet', creds: { apiKey: string; apiSecret: string }, log: (l: string, m: string) => void): DeepflowBridge {
  const listeners = new Set<(e: LiveEvent) => void>();
  const emit = (e: LiveEvent) => listeners.forEach((cb) => cb(e));
  let ws: WebSocket | null = null;
  let ping: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0, stopped = true;

  const stop = () => { stopped = true; clearInterval(ping); clearTimeout(retry); try { ws?.close(); } catch { /* ignore */ } ws = null; };
  const open = () => {
    emit({ kind: 'status', status: 'connecting' });
    const sock = new WebSocket(BYBIT_PRIVATE_WS[env]);
    ws = sock;
    sock.onopen = () => {
      const expires = Date.now() + 10_000;
      sock.send(JSON.stringify({ op: 'auth', args: [creds.apiKey, expires, hmac(creds.apiSecret, `GET/realtime${expires}`)] }));
      ping = setInterval(() => { if (sock.readyState === 1) sock.send('{"op":"ping"}'); }, 20_000);
    };
    sock.onmessage = (ev) => {
      let m: any;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.op === 'auth') {
        if (m.success) {
          attempts = 0;
          emit({ kind: 'status', status: 'authed' });
          sock.send(JSON.stringify({ op: 'subscribe', args: ['position.linear', 'order.linear', 'execution.linear', 'wallet'] }));
        } else { emit({ kind: 'status', status: 'auth_failed', detail: m.ret_msg }); stop(); }
        return;
      }
      if (typeof m.topic === 'string') emit({ kind: 'topic', topic: m.topic.split('.')[0], data: m.data });
    };
    sock.onerror = () => emit({ kind: 'status', status: 'error' });
    sock.onclose = () => {
      clearInterval(ping);
      if (stopped) { emit({ kind: 'status', status: 'closed' }); return; }
      const delay = Math.min(60_000, 1000 * 2 ** attempts++);
      emit({ kind: 'status', status: 'closed', detail: `reconnecting in ${Math.round(delay / 1000)}s` });
      retry = setTimeout(open, delay);
    };
  };

  const notAvailable = async () => { throw new Error('not available in the bot'); };
  return {
    isDesktop: true,
    platform: 'desktop',
    async tradeRequest(method, p, params) {
      const err = checkSignedRequest(method, p, params ?? {});
      if (err) return { ok: false, error: err };
      const ts = String(Date.now());
      let url = `${BYBIT_REST[env]}${p}`;
      let body: string | undefined;
      let payload: string;
      if (method === 'GET') { const qs = toQuery(params); payload = ts + creds.apiKey + '5000' + qs; if (qs) url += '?' + qs; }
      else { body = JSON.stringify(params ?? {}); payload = ts + creds.apiKey + '5000' + body; }
      try {
        const res = await fetch(url, { method, body, headers: { 'Content-Type': 'application/json', 'X-BAPI-API-KEY': creds.apiKey, 'X-BAPI-TIMESTAMP': ts, 'X-BAPI-RECV-WINDOW': '5000', 'X-BAPI-SIGN': hmac(creds.apiSecret, payload) } });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        const j = (await res.json()) as { retCode: number; retMsg: string; result: unknown };
        if (method === 'POST') log(j.retCode === 0 ? 'trade' : 'error', `${p} ${body} → ${j.retCode === 0 ? 'OK' : j.retMsg}`);
        return j.retCode === 0 ? { ok: true, result: j.result } : { ok: false, error: j.retMsg, retCode: j.retCode };
      } catch (e) { return { ok: false, error: (e as Error).message }; }
    },
    async liveConnect() { stop(); stopped = false; attempts = 0; open(); return { ok: true }; },
    async liveDisconnect() { stop(); return { ok: true }; },
    onLiveEvent(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    // unused by the bot
    publicGet: notAvailable as any, keysStatus: notAvailable as any, setKeys: notAvailable as any, clearKeys: notAvailable as any,
    notifyDesktop: async () => false, telegramStatus: notAvailable as any, telegramSet: notAvailable as any, telegramClear: notAvailable as any,
    telegramSend: notAvailable as any, log: () => {}, openLogs: async () => '', appInfo: notAvailable as any, checkUpdates: notAvailable as any,
    installUpdate: async () => {}, onUpdate: () => () => {}, onResume: () => () => {}
  };
}

// ------------------------------------------------------------------ market data (public REST, closed bars only)
export function bybitData(): DataSource {
  let tickCache: { at: number; map: Map<string, { price: number; funding: number | null; turnover: number }> } | null = null;
  const instruments = new Map<string, Asset>();
  return {
    async instruments() {
      const list = await fetchInstruments('linear');
      for (const a of list) instruments.set(a.symbol, a);
      return list;
    },
    async tickers() {
      if (tickCache && Date.now() - tickCache.at < 3000) return tickCache.map;
      const rows = await fetchTickerInfo('linear');
      const map = new Map(rows.map((r) => [r.symbol, { price: r.lastPrice, funding: r.fundingRate, turnover: r.turnover24h }]));
      tickCache = { at: Date.now(), map };
      return map;
    },
    async klines(symbol, tf, limit) {
      const tick = instruments.get(symbol)?.tick ?? 0.0001;
      const rows = await fetchKlines(symbol, 'linear', BYBIT_INTERVAL[tf] ?? '15', Math.min(1000, limit + 1));
      return klinesToBars(rows, tick, TF_MS[tf] ?? 900_000, { dropForming: true }).bars as OHLCBar[];
    },
    async oiChange(symbol, tf) {
      const oi = await fetchOpenInterest(symbol, tf, 13);
      return oi.length >= 2 && oi[0].oi > 0 ? ((oi[oi.length - 1].oi - oi[0].oi) / oi[0].oi) * 100 : null;
    }
  };
}
