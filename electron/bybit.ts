/**
 * Bybit V5 access that runs ONLY in the Electron main process.
 *
 * - The API secret never leaves this process. The renderer can only ask for
 *   a small whitelist of trading endpoints; withdrawals, transfers and
 *   account-setting endpoints are impossible to reach from the UI.
 * - Public market REST is proxied here too, so the app never needs a CORS relay.
 */
import crypto from 'node:crypto';
import WebSocket from 'ws';

export type Env = 'demo' | 'mainnet';

const REST_BASE: Record<Env, string> = {
  demo: 'https://api-demo.bybit.com',
  mainnet: 'https://api.bybit.com'
};
const PRIVATE_WS: Record<Env, string> = {
  demo: 'wss://stream-demo.bybit.com/v5/private',
  mainnet: 'wss://stream.bybit.com/v5/private'
};
const PUBLIC_REST = 'https://api.bybit.com';
const RECV_WINDOW = '5000';

/** Signed endpoints the renderer is allowed to call. Everything else is refused. */
const SIGNED_WHITELIST: Record<string, 'GET' | 'POST'> = {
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

export interface Credentials { apiKey: string; apiSecret: string; env: Env; }

export interface BybitResult<T = unknown> { ok: boolean; result?: T; error?: string; retCode?: number; }

function sign(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function toQuery(params: Record<string, unknown> | undefined): string {
  const qs = new URLSearchParams();
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null) continue;
      qs.append(k, String(v));
    }
  }
  return qs.toString();
}

export async function publicGet(path: string, query: Record<string, unknown>): Promise<BybitResult> {
  if (typeof path !== 'string' || !path.startsWith('/v5/market/')) {
    return { ok: false, error: 'Only /v5/market/* is allowed for public requests' };
  }
  const qs = toQuery(query);
  try {
    const res = await fetch(`${PUBLIC_REST}${path}${qs ? '?' + qs : ''}`);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = (await res.json()) as { retCode: number; retMsg: string; result: unknown };
    if (json.retCode !== 0) return { ok: false, error: json.retMsg, retCode: json.retCode };
    return { ok: true, result: json.result };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function signedRequest(
  creds: Credentials,
  method: 'GET' | 'POST',
  path: string,
  params: Record<string, unknown> = {}
): Promise<BybitResult> {
  const allowed = SIGNED_WHITELIST[path];
  if (!allowed || allowed !== method) return { ok: false, error: `Endpoint not allowed: ${method} ${path}` };
  if (params.category !== undefined && params.category !== 'linear') {
    return { ok: false, error: 'Live trading is limited to USDT perpetuals (category=linear)' };
  }
  const ts = String(Date.now());
  let url = `${REST_BASE[creds.env]}${path}`;
  let body: string | undefined;
  let payload: string;
  if (method === 'GET') {
    const qs = toQuery(params);
    payload = ts + creds.apiKey + RECV_WINDOW + qs;
    if (qs) url += '?' + qs;
  } else {
    body = JSON.stringify(params);
    payload = ts + creds.apiKey + RECV_WINDOW + body;
  }
  try {
    const res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-BAPI-API-KEY': creds.apiKey,
        'X-BAPI-TIMESTAMP': ts,
        'X-BAPI-RECV-WINDOW': RECV_WINDOW,
        'X-BAPI-SIGN': sign(creds.apiSecret, payload)
      },
      body
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const json = (await res.json()) as { retCode: number; retMsg: string; result: unknown };
    if (json.retCode !== 0) return { ok: false, error: json.retMsg || `retCode ${json.retCode}`, retCode: json.retCode };
    return { ok: true, result: json.result };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export type PrivateEvent =
  | { kind: 'status'; status: 'connecting' | 'authed' | 'auth_failed' | 'closed' | 'error'; detail?: string }
  | { kind: 'topic'; topic: string; data: unknown };

/** Private stream with auth, heartbeat and exponential-backoff reconnect. */
export class PrivateStream {
  private ws: WebSocket | null = null;
  private ping: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private attempts = 0;
  private stopped = true;

  constructor(private creds: Credentials, private emit: (e: PrivateEvent) => void) {}

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.ping) clearInterval(this.ping);
    this.retry = null; this.ping = null;
    if (this.ws) { try { this.ws.close(); } catch { /* ignore */ } }
    this.ws = null;
  }

  private open(): void {
    this.emit({ kind: 'status', status: 'connecting' });
    const ws = new WebSocket(PRIVATE_WS[this.creds.env]);
    this.ws = ws;
    ws.on('open', () => {
      const expires = Date.now() + 10_000;
      const signature = sign(this.creds.apiSecret, `GET/realtime${expires}`);
      ws.send(JSON.stringify({ op: 'auth', args: [this.creds.apiKey, expires, signature] }));
      this.ping = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 'ping' }));
      }, 20_000);
    });
    ws.on('message', (raw) => {
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.op === 'auth') {
        if (msg.success) {
          this.attempts = 0;
          this.emit({ kind: 'status', status: 'authed' });
          ws.send(JSON.stringify({ op: 'subscribe', args: ['position.linear', 'order.linear', 'execution.linear', 'wallet'] }));
        } else {
          this.emit({ kind: 'status', status: 'auth_failed', detail: msg.ret_msg });
          this.stop(); // bad keys: do not hammer the server
        }
        return;
      }
      if (typeof msg.topic === 'string') {
        // Topics arrive as e.g. "position.linear" or "position"; normalise to the base name.
        this.emit({ kind: 'topic', topic: msg.topic.split('.')[0], data: msg.data });
      }
    });
    ws.on('error', (err) => this.emit({ kind: 'status', status: 'error', detail: err.message }));
    ws.on('close', () => {
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      if (this.stopped) { this.emit({ kind: 'status', status: 'closed' }); return; }
      const delay = Math.min(30_000, 1000 * 2 ** this.attempts++);
      this.emit({ kind: 'status', status: 'closed', detail: `reconnecting in ${Math.round(delay / 1000)}s` });
      this.retry = setTimeout(() => this.open(), delay);
    });
  }
}
