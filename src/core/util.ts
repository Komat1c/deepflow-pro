export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function decimalsForStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0 || step >= 1) return 0;
  const s = step.toString();
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  return s.includes('.') ? s.split('.')[1].length : 0;
}

/** Round to the nearest tick, then strip floating-point noise. */
export function roundTick(p: number, tick: number): number {
  if (!(tick > 0)) return p;
  return Number((Math.round(p / tick) * tick).toFixed(decimalsForStep(tick)));
}

/** Round a quantity DOWN to the exchange step so we never exceed intended risk. */
export function floorStep(q: number, step: number): number {
  if (!(step > 0)) return q;
  return Number((Math.floor(q / step + 1e-9) * step).toFixed(decimalsForStep(step)));
}

export function fmtPrice(p: number, tick: number): string {
  return Number.isFinite(p) ? p.toFixed(decimalsForStep(tick)) : '—';
}

export function fmtUsd(v: number): string {
  const abs = Math.abs(v);
  const s = abs >= 1000 ? abs.toLocaleString(undefined, { maximumFractionDigits: 2 }) : abs.toFixed(2);
  return (v < 0 ? '-$' : '$') + s;
}

export function fmtVol(v: number): string {
  const a = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (a >= 1e9) return sign + (a / 1e9).toFixed(1) + 'B';
  if (a >= 1e6) return sign + (a / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return sign + (a / 1e3).toFixed(1) + 'K';
  return sign + (a >= 10 ? a.toFixed(0) : a.toFixed(1));
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

export const uid = (p = 'id') => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

/** Local calendar day key (YYYY-MM-DD) — used by the daily guardrail. */
export function localDayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function hhmmss(ts: number): string {
  return new Date(ts).toTimeString().slice(0, 8);
}

export function tzLabel(): string {
  const off = -new Date().getTimezoneOffset() / 60;
  return off === 0 ? 'UTC' : `UTC${off > 0 ? '+' : ''}${off}`;
}

/** Run async tasks with a concurrency cap. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** FNV-1a string hash → 32-bit seed. */
export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export const sleep =(ms: number) => new Promise((r) => setTimeout(r, ms));
