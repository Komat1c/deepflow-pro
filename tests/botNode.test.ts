import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nodeBridge } from '../bot/src/node';

describe('bot Node bridge', () => {
  afterEach(() => vi.unstubAllGlobals());
  const br = nodeBridge('demo', { apiKey: 'KEY', apiSecret: 'SECRET' }, () => {});

  it('refuses anything outside the trading whitelist', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    expect((await br.tradeRequest('POST', '/v5/asset/withdraw/create', { coin: 'USDT' })).error).toMatch(/not allowed/);
    expect((await br.tradeRequest('POST', '/v5/asset/transfer/inter-transfer', {})).error).toMatch(/not allowed/);
    expect((await br.tradeRequest('POST', '/v5/order/create', { category: 'spot' })).error).toMatch(/linear/);
    expect(f).not.toHaveBeenCalled();
  });

  it('signs requests for the demo host with Bybit V5 HMAC', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { orderId: '1' } })));
    vi.stubGlobal('fetch', f);
    const r = await br.tradeRequest('POST', '/v5/order/create', { category: 'linear', symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market', qty: '0.001' });
    expect(r.ok).toBe(true);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('https://api-demo.bybit.com/v5/order/create');
    const h = init.headers;
    const expected = crypto.createHmac('sha256', 'SECRET').update(h['X-BAPI-TIMESTAMP'] + 'KEY' + '5000' + init.body).digest('hex');
    expect(h['X-BAPI-SIGN']).toBe(expected);
  });
});
