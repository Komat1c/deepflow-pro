/** Which signed Bybit endpoints DeepFlow may call. Shared by the Android bridge and the Termux bot. */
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

/** Returns an error message, or null when the request is allowed. */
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

export const BYBIT_REST = { demo: 'https://api-demo.bybit.com', mainnet: 'https://api.bybit.com' } as const;
export const BYBIT_PRIVATE_WS = { demo: 'wss://stream-demo.bybit.com/v5/private', mainnet: 'wss://stream.bybit.com/v5/private' } as const;
