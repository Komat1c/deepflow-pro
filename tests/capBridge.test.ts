import { describe, expect, it, vi } from 'vitest';

// Capacitor plugins are native; stub them for unit tests
vi.mock('@capacitor/core', () => ({ CapacitorHttp: { request: vi.fn() }, Capacitor: { isNativePlatform: () => false } }));
vi.mock('@capacitor/app', () => ({ App: { getInfo: async () => ({ version: '11.2.0' }), addListener: async () => ({ remove() {} }) } }));
vi.mock('@capacitor/local-notifications', () => ({ LocalNotifications: { requestPermissions: async () => ({ display: 'granted' }), schedule: vi.fn() } }));

const store = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
(globalThis as any).window = globalThis;

import { checkSignedRequest, createCapBridge, hmacHex, toQuery } from '../src/mobile/capBridge';

describe('android bridge', () => {
  it('enforces the same endpoint whitelist as the desktop app', () => {
    expect(checkSignedRequest('POST', '/v5/asset/withdraw/create', {})).toMatch(/not allowed/);
    expect(checkSignedRequest('GET', '/v5/order/create', {})).toMatch(/not allowed/);
    expect(checkSignedRequest('POST', '/v5/order/create', { category: 'spot' })).toMatch(/USDT perpetuals/);
    expect(checkSignedRequest('POST', '/v5/order/create', { category: 'linear' })).toBeNull();
  });

  it('computes Bybit HMAC-SHA256 signatures', async () => {
    // reference value from Node crypto: createHmac('sha256','secret').update('message').digest('hex')
    expect(await hmacHex('secret', 'message')).toBe('8b5f48702995c1598c573db1e21866a9b825d4a794d169d7060a03605796360b');
    expect(toQuery({ a: 1, b: undefined, c: 'x' })).toBe('a=1&c=x');
  });

  it('signs POST bodies exactly as sent and only talks to Bybit after keys are set', async () => {
    const calls: any[] = [];
    const http = vi.fn(async (o: any) => { calls.push(o); return { status: 200, data: { retCode: 0, retMsg: 'OK', result: { orderId: '1' } } }; });
    const br = createCapBridge(http);
    expect((await br.tradeRequest('POST', '/v5/order/create', { category: 'linear' })).error).toMatch(/No API keys/);
    expect((await br.setKeys({ apiKey: 'KEY12345', apiSecret: 'SECRET', env: 'demo', remember: false })).ok).toBe(true);
    const params = { category: 'linear', symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market', qty: '0.01' };
    const r = await br.tradeRequest('POST', '/v5/order/create', params);
    expect(r.ok).toBe(true);
    const c = calls[0];
    expect(c.url).toBe('https://api-demo.bybit.com/v5/order/create');
    expect(c.data).toBe(JSON.stringify(params)); // raw string body: what we signed is what we send
    const expected = await hmacHex('SECRET', c.headers['X-BAPI-TIMESTAMP'] + 'KEY12345' + '5000' + c.data);
    expect(c.headers['X-BAPI-SIGN']).toBe(expected);
    expect((await br.tradeRequest('POST', '/v5/asset/transfer/inter-transfer', {})).ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('maps Bybit errors and restricts public calls to market data', async () => {
    const br = createCapBridge(async () => ({ status: 200, data: { retCode: 10001, retMsg: 'params error' } }));
    expect(await br.publicGet('/v5/market/tickers', { category: 'linear' })).toMatchObject({ ok: false, error: 'params error', retCode: 10001 });
    expect((await br.publicGet('/v5/account/info', {})).error).toMatch(/Only \/v5\/market/);
  });

  it('validates Telegram settings', async () => {
    const br = createCapBridge(async () => ({ status: 200, data: { ok: true } }));
    expect((await br.telegramSet('bad', '1')).ok).toBe(false);
    expect((await br.telegramSend('x')).error).toMatch(/not configured/);
  });
});
