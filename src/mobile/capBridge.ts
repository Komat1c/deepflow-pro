/**
 * Android implementation of the DeepFlow bridge (same interface as the Electron preload).
 *
 *  - Bybit REST goes through Capacitor's NATIVE HTTP client, so there are no browser CORS limits.
 *  - Signed requests are restricted to the same whitelist as the desktop app (orders, stops,
 *    position/order/wallet reads). Withdrawals and transfers can't be sent.
 *  - API keys and the Telegram token are AES-GCM encrypted with a non-extractable key (vault.ts).
 */
import { CapacitorHttp } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { BridgeResult, DeepflowBridge, KeyStatus, LiveEvent, UpdateStatus } from '../core/bridge';
import { vaultDelete, vaultGet, vaultHas, vaultSet } from './vault';

type Env = 'demo' | 'mainnet';
interface Creds { apiKey: string; apiSecret: string; env: Env; }

const REST: Record<Env, string> = { demo: 'https://api-demo.bybit.com', mainnet: 'https://api.bybit.com' };
const PRIV_WS: Record<Env, string> = { demo: 'wss://stream-demo.bybit.com/v5/private', mainnet: 'wss://stream.bybit.com/v5/private' };
const RECV = '5000';

export const SIGNED_WHITELIST: Record<string, 'GET' | 'POST'> = {
  '/v5/order/create': 'POST',
  '/v5/order/amend': 'POST',
  '/v5/order/cancel': 'POST',
  '/v5/order/cancel-all': 'POST',
  '/v5/position/trading-stop': 'POST',
  '/v5/position/list': 'GET',
  '/v5/order/realtime': 'GET',
  '/v5/position/closed-pnl': 'GET',
  '/v5/account/wallet-balance': 'GET'
};

/** Same request policy as the desktop main process. Returns an error message or null. */
export function checkSignedRequest(method: string, path: string, params: Record<string, unknown>): string | null {
  const allowed = SIGNED_WHITELIST[path];
  if (!allowed || allowed !== method) return `Endpoint not allowed: ${method} ${path}`;
  if (params.category !== undefined && params.category !== 'linear') return 'Live trading is limited to USDT perpetuals (category=linear)';
  return null;
}

export function toQuery(params: Record<string, unknown> | undefined): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== null) qs.append(k, String(v));
  return qs.toString();
}

export async function hmacHex(secret: string, msg: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

type HttpFn = (opts: { url: string; method: string; headers?: Record<string, string>; data?: string }) => Promise<{ status: number; data: unknown }>;

const nativeHttp: HttpFn = async (o) => {
  const r = await CapacitorHttp.request({ url: o.url, method: o.method, headers: o.headers, data: o.data, responseType: 'json' });
  return { status: r.status, data: r.data };
};

function parseBybit(res: { status: number; data: unknown }): BridgeResult {
  if (res.status < 200 || res.status >= 300) return { ok: false, error: `HTTP ${res.status}` };
  const json = (typeof res.data === 'string' ? JSON.parse(res.data) : res.data) as { retCode: number; retMsg: string; result: unknown };
  if (!json || json.retCode !== 0) return { ok: false, error: json?.retMsg || `retCode ${json?.retCode}`, retCode: json?.retCode };
  return { ok: true, result: json.result };
}

export function createCapBridge(http: HttpFn = nativeHttp): DeepflowBridge {
  let creds: Creds | null = null;
  let tg: { token: string; chatId: string } | null = null;
  let remembered = vaultHas('bybit');
  const liveListeners = new Set<(e: LiveEvent) => void>();
  const updateListeners = new Set<(s: UpdateStatus) => void>();
  const logRing: string[] = [];
  let ws: WebSocket | null = null;
  let ping = 0, retry = 0, attempts = 0, stopped = true;
  let notifReady: Promise<boolean> | null = null;
  const tgSent: number[] = [];

  const ready = (async () => {
    creds = await vaultGet<Creds>('bybit');
    tg = await vaultGet<{ token: string; chatId: string }>('telegram');
  })();

  const emit = (e: LiveEvent) => liveListeners.forEach((cb) => cb(e));
  const status = (): KeyStatus => ({
    hasKeys: !!creds, env: creds?.env ?? null,
    keyHint: creds ? `${creds.apiKey.slice(0, 4)}…${creds.apiKey.slice(-3)}` : '',
    remembered, encryptionAvailable: !!crypto?.subtle
  });

  function stopStream() {
    stopped = true;
    clearInterval(ping); clearTimeout(retry);
    try { ws?.close(); } catch { /* ignore */ }
    ws = null;
  }

  function openStream() {
    if (!creds) return;
    const c = creds;
    emit({ kind: 'status', status: 'connecting' });
    const sock = new WebSocket(PRIV_WS[c.env]);
    ws = sock;
    sock.onopen = async () => {
      const expires = Date.now() + 10_000;
      sock.send(JSON.stringify({ op: 'auth', args: [c.apiKey, expires, await hmacHex(c.apiSecret, `GET/realtime${expires}`)] }));
      ping = window.setInterval(() => { if (sock.readyState === 1) sock.send(JSON.stringify({ op: 'ping' })); }, 20_000);
    };
    sock.onmessage = (ev) => {
      let m: any;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.op === 'auth') {
        if (m.success) {
          attempts = 0;
          emit({ kind: 'status', status: 'authed' });
          sock.send(JSON.stringify({ op: 'subscribe', args: ['position.linear', 'order.linear', 'execution.linear', 'wallet'] }));
        } else {
          emit({ kind: 'status', status: 'auth_failed', detail: m.ret_msg });
          stopStream();
        }
        return;
      }
      if (typeof m.topic === 'string') emit({ kind: 'topic', topic: m.topic.split('.')[0], data: m.data });
    };
    sock.onerror = () => emit({ kind: 'status', status: 'error' });
    sock.onclose = () => {
      clearInterval(ping);
      if (stopped) { emit({ kind: 'status', status: 'closed' }); return; }
      const delay = Math.min(30_000, 1000 * 2 ** attempts++);
      emit({ kind: 'status', status: 'closed', detail: `reconnecting in ${Math.round(delay / 1000)}s` });
      retry = window.setTimeout(openStream, delay);
    };
  }

  const bridge: DeepflowBridge = {
    isDesktop: true,
    platform: 'android',

    async publicGet(path, query) {
      if (!path.startsWith('/v5/market/')) return { ok: false, error: 'Only /v5/market/* is allowed for public requests' };
      const qs = toQuery(query);
      try { return parseBybit(await http({ url: `https://api.bybit.com${path}${qs ? '?' + qs : ''}`, method: 'GET' })); }
      catch (e) { return { ok: false, error: (e as Error).message }; }
    },

    async keysStatus() { await ready; return status(); },

    async setKeys(input) {
      await ready;
      const apiKey = String(input?.apiKey ?? '').trim(), apiSecret = String(input?.apiSecret ?? '').trim();
      if (!apiKey || !apiSecret) return { ok: false, error: 'API key and secret are both required' };
      stopStream();
      creds = { apiKey, apiSecret, env: input.env === 'mainnet' ? 'mainnet' : 'demo' };
      if (input.remember) { await vaultSet('bybit', creds); remembered = true; }
      else { vaultDelete('bybit'); remembered = false; }
      return { ok: true, status: status() };
    },

    async clearKeys() { stopStream(); creds = null; vaultDelete('bybit'); remembered = false; return status(); },

    async liveConnect() {
      await ready;
      if (!creds) return { ok: false, error: 'No API keys set' };
      stopStream();
      stopped = false;
      attempts = 0;
      openStream();
      return { ok: true };
    },

    async liveDisconnect() { stopStream(); return { ok: true }; },

    async tradeRequest(method, path, params) {
      await ready;
      if (!creds) return { ok: false, error: 'No API keys set' };
      const err = checkSignedRequest(method, path, params ?? {});
      if (err) return { ok: false, error: err };
      const ts = String(Date.now());
      let url = `${REST[creds.env]}${path}`;
      let body: string | undefined;
      let payload: string;
      if (method === 'GET') {
        const qs = toQuery(params);
        payload = ts + creds.apiKey + RECV + qs;
        if (qs) url += '?' + qs;
      } else {
        body = JSON.stringify(params ?? {});
        payload = ts + creds.apiKey + RECV + body;
      }
      try {
        const res = await http({
          url, method, data: body,
          headers: {
            'Content-Type': 'application/json', 'X-BAPI-API-KEY': creds.apiKey, 'X-BAPI-TIMESTAMP': ts,
            'X-BAPI-RECV-WINDOW': RECV, 'X-BAPI-SIGN': await hmacHex(creds.apiSecret, payload)
          }
        });
        const r = parseBybit(res);
        if (method === 'POST') bridge.log(r.ok ? 'trade' : 'error', `${path} ${body} → ${r.ok ? 'OK' : r.error}`);
        return r;
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },

    onLiveEvent(cb) { liveListeners.add(cb); return () => liveListeners.delete(cb); },

    async notifyDesktop(title, body) {
      try {
        notifReady ??= LocalNotifications.requestPermissions().then((p) => p.display === 'granted').catch(() => false);
        if (!(await notifReady)) return false;
        await LocalNotifications.schedule({ notifications: [{ id: Math.floor(Math.random() * 2_000_000_000), title, body, smallIcon: 'ic_stat_deepflow', iconColor: '#22d3ee' }] });
        return true;
      } catch { return false; }
    },

    async telegramStatus() { await ready; return { configured: !!tg, chatId: tg?.chatId ?? '', tokenHint: tg ? `${tg.token.slice(0, 6)}…` : '' }; },
    async telegramSet(token, chatId) {
      token = token.trim(); chatId = chatId.trim();
      if (!/^\d+:[\w-]{20,}$/.test(token)) return { ok: false, error: 'That does not look like a bot token (123456:ABC…)' };
      if (!/^-?\d+$/.test(chatId) && !/^@\w+$/.test(chatId)) return { ok: false, error: 'Chat ID should be a number (or @channel)' };
      tg = { token, chatId };
      await vaultSet('telegram', tg);
      return { ok: true };
    },
    async telegramClear() { tg = null; vaultDelete('telegram'); return { configured: false, chatId: '', tokenHint: '' }; },
    async telegramSend(text) {
      await ready;
      if (!tg) return { ok: false, error: 'Telegram not configured' };
      const now = Date.now();
      while (tgSent.length && now - tgSent[0] > 60_000) tgSent.shift();
      if (tgSent.length >= 20) return { ok: false, error: 'Rate limited (20 messages/min)' };
      tgSent.push(now);
      try {
        const res = await http({
          url: `https://api.telegram.org/bot${tg.token}/sendMessage`, method: 'POST', headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify({ chat_id: tg.chatId, text: String(text).slice(0, 3900), disable_web_page_preview: true })
        });
        const j = (typeof res.data === 'string' ? JSON.parse(res.data) : res.data) as { ok: boolean; description?: string };
        return j?.ok ? { ok: true } : { ok: false, error: j?.description ?? `HTTP ${res.status}` };
      } catch (e) { return { ok: false, error: (e as Error).message }; }
    },

    log(level, msg) {
      logRing.push(`${new Date().toISOString()} [${level.toUpperCase().padEnd(5)}] ${msg}`);
      if (logRing.length > 2000) logRing.splice(0, logRing.length - 2000);
    },
    async openLogs() {
      // no file manager integration: copy the recent log to the clipboard so it can be pasted into a chat
      try { await navigator.clipboard.writeText(logRing.slice(-400).join('\n')); return 'copied'; } catch { return ''; }
    },

    async appInfo() {
      let version = '';
      try { version = (await CapApp.getInfo()).version; } catch { /* web */ }
      return { version, update: { state: 'disabled', detail: 'Android: install new APKs from your GitHub Releases page' }, logDir: 'in-app (Log tab / copy to clipboard)', packaged: true };
    },
    async checkUpdates() { return { state: 'disabled', detail: 'Android: install new APKs from your GitHub Releases page' }; },
    async installUpdate() { /* not applicable */ },
    onUpdate(cb) { updateListeners.add(cb); return () => updateListeners.delete(cb); },
    onResume(cb) {
      const h = CapApp.addListener('resume', () => cb(Date.now()));
      return () => { h.then((x) => x.remove()); };
    }
  };
  return bridge;
}
