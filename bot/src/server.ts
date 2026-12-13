/**
 * Local control API for the DeepFlow app's Bot tab. Every request needs the token from config.json.
 * Secrets (API keys, Telegram token) are never returned and can't be changed through the API.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { validateConfig } from '../../src/bot/config';
import type { BotEngine } from '../../src/bot/engine';
import type { BotConfig, BotMode } from '../../src/bot/types';

export function publicConfig(c: BotConfig) {
  return {
    ...c,
    keys: { demo: !!c.keys.demo, live: !!c.keys.live },
    telegram: c.telegram ? { chatId: c.telegram.chatId } : null,
    api: { host: c.api.host, port: c.api.port }
  };
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function startServer(engine: BotEngine, getConfig: () => BotConfig, saveConfig: (c: BotConfig) => void, log: (l: string, m: string) => void) {
  const cfg = getConfig();
  let failures = 0;
  const server = http.createServer(async (req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'authorization, content-type',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS'
      });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'OPTIONS') return send(204, {});
    const auth = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!safeEqual(auth, getConfig().api.token)) {
      if (++failures % 20 === 0) log('warn', `API: ${failures} failed auth attempts`);
      await new Promise((r) => setTimeout(r, 400)); // slow down guessing
      return send(401, { error: 'bad token' });
    }
    let body: any = {};
    if (req.method === 'POST' || req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const c of req) { chunks.push(c as Buffer); if (chunks.reduce((s, b) => s + b.length, 0) > 512_000) return send(413, { error: 'too large' }); }
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { return send(400, { error: 'invalid JSON' }); }
    }
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      switch (`${req.method} ${url.pathname}`) {
        case 'GET /status': return send(200, engine.status());
        case 'GET /config': return send(200, publicConfig(getConfig()));
        case 'GET /journal': return send(200, engine.journal.slice(0, Math.min(1000, Number(url.searchParams.get('limit')) || 200)));
        case 'PUT /config': {
          const cur = getConfig();
          // only trading settings are editable remotely; keys/telegram/api stay file-only
          const next: BotConfig = {
            ...cur,
            universe: body.universe ?? cur.universe,
            strategies: body.strategies ?? cur.strategies,
            risk: { ...cur.risk, ...(body.risk ?? {}) },
            gates: body.gates ?? cur.gates,
            paperBalance: body.paperBalance ?? cur.paperBalance
          };
          const errs = validateConfig(next);
          if (errs.length) return send(400, { error: errs.join('; ') });
          saveConfig(next);
          engine.updateConfig(next);
          return send(200, publicConfig(next));
        }
        case 'POST /pause': engine.pause(body.reason || 'paused from app'); return send(200, engine.status());
        case 'POST /resume': engine.resume(); return send(200, engine.status());
        case 'POST /flatten': await engine.flattenAll(); return send(200, engine.status());
        case 'POST /run': { const sigs = await engine.runCycle(engine.activeTfs()); return send(200, { signals: sigs.length, status: engine.status() }); }
        case 'POST /promote': { const r = await engine.promote(body.target as BotMode, String(body.confirm ?? '')); return send(r.ok ? 200 : 400, r.ok ? engine.status() : r); }
        case 'POST /demote': { const r = await engine.demote(body.target as BotMode); return send(r.ok ? 200 : 400, r.ok ? engine.status() : r); }
        default: return send(404, { error: 'not found' });
      }
    } catch (err) {
      log('error', `API ${req.method} ${url.pathname}: ${(err as Error).message}`);
      return send(500, { error: (err as Error).message });
    }
  });
  server.listen(cfg.api.port, cfg.api.host, () => log('info', `Control API on http://${cfg.api.host}:${cfg.api.port} (token required)`));
  return server;
}
