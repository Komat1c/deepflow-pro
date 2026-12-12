import type { Bar, Drawing, Level } from '../core/types';
import { clamp, fmtPrice } from '../core/util';
import { valueArea } from '../engine/indicators';
import { timeToBarIdx, Viewport } from './viewport';

export const OTE_LEVELS = [0, 0.5, 0.618, 0.705, 0.786, 1];

export function drawingCoords(d: Drawing, bars: Bar[], vp: Viewport, durMs: number) {
  const b1 = timeToBarIdx(bars, d.t1, durMs);
  const b2 = timeToBarIdx(bars, d.t2, durMs);
  return { b1, b2, x1: vp.barToX(b1), x2: vp.barToX(b2), y1: vp.priceToY(d.p1), y2: vp.priceToY(d.p2) };
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1, dy = y2 - y1;
  const len = dx * dx + dy * dy;
  if (len < 1e-6) return Math.hypot(px - x1, py - y1);
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / len, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function hitTestDrawing(drawings: Drawing[], x: number, y: number, bars: Bar[], vp: Viewport, durMs: number): string | null {
  const tol = 7;
  for (let i = drawings.length - 1; i >= 0; i--) {
    const d = drawings[i];
    const c = drawingCoords(d, bars, vp, durMs);
    if (d.type === 'hline') { if (Math.abs(y - c.y1) <= tol) return d.id; continue; }
    if (d.type === 'trendline' || d.type === 'measure') { if (distToSegment(x, y, c.x1, c.y1, c.x2, c.y2) <= tol) return d.id; continue; }
    if (x >= Math.min(c.x1, c.x2) - tol && x <= Math.max(c.x1, c.x2) + tol && y >= Math.min(c.y1, c.y2) - tol && y <= Math.max(c.y1, c.y2) + tol) return d.id;
  }
  return null;
}

export function drawDrawing(ctx: CanvasRenderingContext2D, d: Drawing, bars: Bar[], vp: Viewport, durMs: number, tick: number, selected: boolean) {
  const { b1, b2, x1, x2, y1, y2 } = drawingCoords(d, bars, vp, durMs);
  const pW = vp.plotW;
  const col = selected ? '#fde047' : '#22d3ee';
  ctx.save();
  ctx.strokeStyle = col;
  ctx.lineWidth = selected ? 2 : 1.4;
  ctx.font = '700 9px ui-monospace, monospace';
  ctx.textBaseline = 'alphabetic';

  if (d.type === 'hline') {
    ctx.beginPath(); ctx.moveTo(0, y1); ctx.lineTo(pW, y1); ctx.stroke();
    ctx.fillStyle = col; ctx.textAlign = 'left';
    ctx.fillText(fmtPrice(d.p1, tick), 8, y1 - 4);
  } else if (d.type === 'trendline') {
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  } else if (d.type === 'rect') {
    ctx.fillStyle = 'rgba(34,211,238,0.12)';
    ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
    ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
  } else if (d.type === 'fib') {
    const lx = Math.min(x1, x2), rx = Math.max(x1 + 40, x2);
    const diff = d.p2 - d.p1;
    const y618 = vp.priceToY(d.p2 - diff * 0.618), y786 = vp.priceToY(d.p2 - diff * 0.786);
    ctx.fillStyle = 'rgba(245,158,11,0.10)';
    ctx.fillRect(lx, Math.min(y618, y786), rx - lx, Math.abs(y786 - y618));
    for (const lv of OTE_LEVELS) {
      const p = d.p2 - diff * lv;
      const y = vp.priceToY(p);
      const ote = lv >= 0.618 && lv <= 0.786;
      ctx.strokeStyle = selected ? col : ote ? '#f59e0b' : 'rgba(148,163,184,0.6)';
      ctx.lineWidth = lv === 0.705 ? 1.6 : 1;
      ctx.beginPath(); ctx.moveTo(lx, y); ctx.lineTo(rx, y); ctx.stroke();
      ctx.fillStyle = ctx.strokeStyle; ctx.textAlign = 'left';
      ctx.fillText(`${lv} (${fmtPrice(p, tick)})`, lx + 4, y - 3);
    }
  } else if (d.type === 'frvp') {
    const i1 = clamp(Math.floor(Math.min(b1, b2)), 0, Math.max(0, bars.length - 1));
    const i2 = clamp(Math.ceil(Math.max(b1, b2)), 0, Math.max(0, bars.length - 1));
    const map = new Map<number, Level>();
    for (let i = i1; i <= i2; i++) {
      bars[i]?.levels.forEach((lv, k) => {
        const e = map.get(k);
        if (e) { e.bid += lv.bid; e.ask += lv.ask; } else map.set(k, { ...lv });
      });
    }
    const va = valueArea(map.values());
    const lx = Math.min(x1, x2), rx = Math.max(x1, x2), w = Math.max(20, rx - lx);
    if (va && va.maxVol > 0) {
      map.forEach((e) => {
        const y = vp.priceToY(e.price);
        const bw = ((e.bid + e.ask) / va.maxVol) * Math.min(w * 0.75, 120);
        ctx.fillStyle = e.price >= va.val && e.price <= va.vah ? 'rgba(34,211,238,0.34)' : 'rgba(100,116,139,0.22)';
        ctx.fillRect(lx, y - 2, bw, 4);
      });
      const yp = vp.priceToY(va.poc);
      ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(lx, yp); ctx.lineTo(rx, yp); ctx.stroke();
      ctx.fillStyle = '#94a3b8'; ctx.textAlign = 'left';
      ctx.fillText(`POC ${fmtPrice(va.poc, tick)}  VAH ${fmtPrice(va.vah, tick)}  VAL ${fmtPrice(va.val, tick)}`, lx + 4, Math.min(y1, y2) - 4);
    }
    ctx.strokeStyle = selected ? col : 'rgba(148,163,184,0.35)';
    ctx.strokeRect(lx, Math.min(y1, y2), w, Math.max(10, Math.abs(y2 - y1)));
  } else if (d.type === 'measure') {
    const lx = Math.min(x1, x2), ty = Math.min(y1, y2);
    ctx.fillStyle = d.p2 >= d.p1 ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.12)';
    ctx.fillRect(lx, ty, Math.abs(x2 - x1), Math.abs(y2 - y1));
    ctx.strokeRect(lx, ty, Math.abs(x2 - x1), Math.abs(y2 - y1));
    const dp = d.p2 - d.p1;
    const pct = (dp / Math.max(1e-12, d.p1)) * 100;
    ctx.fillStyle = col; ctx.textAlign = 'left';
    ctx.fillText(`${dp >= 0 ? '+' : ''}${fmtPrice(dp, tick)} (${pct.toFixed(2)}%) · ${Math.abs(Math.round(b2 - b1))} bars`, lx + 4, ty - 6);
  }

  if (selected) {
    const handle = (hx: number, hy: number) => { ctx.fillStyle = col; ctx.fillRect(hx - 4, hy - 4, 8, 8); };
    if (d.type === 'hline') { handle(pW * 0.25, y1); handle(pW * 0.75, y1); } else { handle(x1, y1); handle(x2, y2); }
  }
  ctx.restore();
}
