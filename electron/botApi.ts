/** Validation + transport for the app → bot control API. Lives in electron/ so the main process can compile it; the renderer and Android bridge import it via src/bot/api.ts. */
export const BOT_ROUTES: Record<string, 'GET' | 'POST' | 'PUT'> = {
  '/status': 'GET', '/config': 'GET', '/journal': 'GET',
  'PUT /config': 'PUT',
  '/pause': 'POST', '/resume': 'POST', '/flatten': 'POST', '/run': 'POST', '/promote': 'POST', '/demote': 'POST'
};

export interface BotRequest { base: string; token: string; method: 'GET' | 'POST' | 'PUT'; path: string; body?: unknown; }
export interface BotResponse { ok: boolean; status: number; data?: any; error?: string; }

/** Returns the full URL, or an error string. Only http(s) bases with no path, only the bot's own routes. */
export function checkBotRequest(r: BotRequest): { url: string } | { error: string } {
  let u: URL;
  try { u = new URL(r.base); } catch { return { error: 'Bot address is not a valid URL' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'Bot address must start with http:// or https://' };
  if (u.pathname !== '/' || u.search || u.username) return { error: 'Bot address must be just host:port, e.g. http://127.0.0.1:8790' };
  const path = r.path.split('?')[0];
  const allowed = r.method === 'PUT' ? BOT_ROUTES[`PUT ${path}`] : BOT_ROUTES[path];
  if (allowed !== r.method) return { error: `Not a bot route: ${r.method} ${path}` };
  return { url: `${u.origin}${r.path}` };
}

/** Plain fetch transport (Electron main process and browser builds). */
export async function fetchBot(r: BotRequest): Promise<BotResponse> {
  const chk = checkBotRequest(r);
  if ('error' in chk) return { ok: false, status: 0, error: chk.error };
  try {
    const res = await fetch(chk.url, {
      method: r.method,
      headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/json' },
      body: r.method === 'GET' ? undefined : JSON.stringify(r.body ?? {}),
      signal: AbortSignal.timeout(15_000)
    });
    const data: any = await res.json().catch(() => ({}));
    return res.ok ? { ok: true, status: res.status, data } : { ok: false, status: res.status, error: data?.error ?? `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, status: 0, error: `Can't reach the bot (${(e as Error).message}). Is it running?` };
  }
}
