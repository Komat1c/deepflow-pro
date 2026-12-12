import type { App } from '../app/App';
import { clamp, fmtPrice, fmtVol, hhmm, tzLabel } from '../core/util';
import { sessionVWAP, bollingerAt, valueArea } from '../engine/indicators';
import { classifySession } from '../engine/smc';
import { unrealized } from '../trading/broker';
import { LiquidityHeatmap } from '../engine/heatmap';

import { drawDrawing } from './drawings';
import { AXIS_B, avgBarMs, barIdxToTime, timeToBarIdx } from './viewport';

const SESSION_STYLE: Record<string, { color: string; bg: string }> = {
  ASIA: { color: '#22d3ee', bg: 'rgba(34,211,238,0.05)' },
  LONDON: { color: '#f59e0b', bg: 'rgba(245,158,11,0.05)' },
  'NEW YORK': { color: '#a855f7', bg: 'rgba(168,85,247,0.06)' }
};

function prepCanvas(cv: HTMLCanvasElement): CanvasRenderingContext2D | null {
  const W = cv.clientWidth, H = cv.clientHeight;
  if (W < 20 || H < 20) return null;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.floor(W * dpr) || cv.height !== Math.floor(H * dpr)) {
    cv.width = Math.floor(W * dpr);
    cv.height = Math.floor(H * dpr);
  }
  const ctx = cv.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

function niceStep(span: number, target: number) {
  const raw = span / Math.max(2, target);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  return ([1, 2, 2.5, 5, 10].find((m) => m * pow >= raw) ?? 10) * pow;
}

export function renderMain(app: App, cv: HTMLCanvasElement, hud: HudEls) {
  const ctx = prepCanvas(cv);
  if (!ctx) return;
  const vp = app.vp;
  vp.width = cv.clientWidth;
  vp.height = cv.clientHeight;
  const W = vp.width, H = vp.height, pW = vp.plotW, pH = vp.plotH;
  const ind = app.ws.ind;
  const tick = app.tick;
  const bars = app.bars;
  const dc = app.ws.theme === 'deepcharts';
  const UP = dc ? '#3b82f6' : '#10b981';
  const DN = '#ef4444';
  const mono = (sz: number, w = 400) => `${w} ${sz}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

  ctx.fillStyle = '#0b0b0e';
  ctx.fillRect(0, 0, W, H);

  // ---- price grid
  const span = Math.max(tick * 4, vp.priceTop - vp.priceBot);
  const step = niceStep(span, Math.floor(pH / 56));
  ctx.font = mono(10);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  for (let p = Math.ceil(vp.priceBot / step) * step; p <= vp.priceTop; p += step) {
    const y = Math.round(vp.priceToY(p)) + 0.5;
    if (y < 0 || y > pH) continue;
    ctx.strokeStyle = 'rgba(38,38,52,0.55)';
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(pW, y); ctx.stroke();
    ctx.fillStyle = '#64748b';
    ctx.fillText(fmtPrice(p, tick), pW + 6, y);
  }

  if (!bars.length) {
    ctx.fillStyle = '#94a3b8'; ctx.font = mono(12, 700); ctx.textAlign = 'center';
    ctx.fillText(app.chartNotice || 'No data yet', pW / 2, pH / 2);
    drawAxes(ctx, app, W, H, pW, pH, 0, -1);
    return;
  }

  const smc = app.smc();
  const [s0, s1] = vp.visibleRange(bars.length);
  const durMs = avgBarMs(bars, app.tfMs);

  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, pW, pH); ctx.clip();
  ctx.textBaseline = 'alphabetic';

  // ---- liquidity heatmap (resting order-book size over time)
  if (ind.showHeatmap && app.heatmap.length && !app.replay.active) {
    const t0 = barIdxToTime(bars, s0 - 1, durMs), t1 = Date.now();
    const cols = app.heatmap.window(t0, t1, Math.max(60, Math.floor(pW / 2)));
    if (cols.length) {
      const ref = LiquidityHeatmap.percentile(cols, 0.97);
      const rowH = Math.max(1, Math.min(6, Math.abs(vp.priceToY(0) - vp.priceToY(tick))));
      for (let c = 0; c < cols.length; c++) {
        const col = cols[c];
        const x1 = vp.barToX(timeToBarIdx(bars, col.ts, durMs) - 0.5);
        const x2 = c + 1 < cols.length ? vp.barToX(timeToBarIdx(bars, cols[c + 1].ts, durMs) - 0.5) : vp.barToX(bars.length - 0.5);
        if (x2 < 0 || x1 > pW) continue;
        const w = Math.max(1, x2 - x1);
        for (let i = 0; i < col.prices.length; i++) {
          const v = col.sizes[i] / ref;
          if (v < 0.18) continue;
          const y = vp.priceToY(col.prices[i]);
          if (y < -4 || y > pH + 4) continue;
          const a = Math.min(0.75, v * 0.5);
          ctx.fillStyle = v > 1.4 ? `rgba(250,204,21,${a})` : v > 0.8 ? `rgba(249,115,22,${a})` : `rgba(56,189,248,${a * 0.8})`;
          ctx.fillRect(x1, y - rowH / 2, w, rowH);
        }
      }
    }
  }

  // ---- sessions
  if (ind.showSessionBoxes || ind.showSessionHL) {
    const boxes = smc.sessionBoxes.filter((b) => b.id !== 'OFF');
    boxes.forEach((sb, i) => {
      const st = SESSION_STYLE[sb.id];
      const x1 = vp.barToX(sb.startIdx) - vp.barW * 0.45, x2 = vp.barToX(sb.endIdx) + vp.barW * 0.45;
      const y1 = vp.priceToY(sb.high), y2 = vp.priceToY(sb.low);
      if (ind.showSessionBoxes && x2 >= 0 && x1 <= pW) {
        ctx.save();
        ctx.fillStyle = st.bg; ctx.fillRect(x1, y1, Math.max(4, x2 - x1), Math.max(4, y2 - y1));
        ctx.strokeStyle = st.color; ctx.globalAlpha = sb.closed ? 0.35 : 0.75;
        if (!sb.closed) ctx.setLineDash([4, 3]);
        ctx.strokeRect(x1, y1, Math.max(4, x2 - x1), Math.max(4, y2 - y1));
        ctx.globalAlpha = 0.9; ctx.fillStyle = st.color; ctx.font = mono(9, 700); ctx.textAlign = 'left';
        ctx.fillText(sb.closed ? sb.id : `${sb.id} • LIVE`, x1 + 4, y1 + 11);
        ctx.restore();
      }
      if (ind.showSessionHL && sb.closed && i >= boxes.length - 4) {
        ctx.save();
        ctx.strokeStyle = st.color; ctx.setLineDash([3, 3]);
        ctx.globalAlpha = sb.highSwept ? 0.2 : 0.6;
        ctx.beginPath(); ctx.moveTo(x2, y1); ctx.lineTo(pW, y1); ctx.stroke();
        ctx.globalAlpha = sb.lowSwept ? 0.2 : 0.6;
        ctx.beginPath(); ctx.moveTo(x2, y2); ctx.lineTo(pW, y2); ctx.stroke();
        ctx.globalAlpha = 0.85; ctx.fillStyle = st.color; ctx.font = mono(8.5, 700); ctx.textAlign = 'right';
        ctx.fillText(`${sb.id[0]}H`, pW - 4, y1 - 4); ctx.fillText(`${sb.id[0]}L`, pW - 4, y2 + 10);
        ctx.restore();
      }
    });
  }

  // ---- session volume profile
  if (ind.showVP && app.sessionVP.size) {
    const va = valueArea(app.sessionVP.values());
    if (va && va.maxVol > 0) {
      const vpW = Math.min(90, pW * 0.14);
      ctx.fillStyle = 'rgba(59,130,246,0.05)';
      ctx.fillRect(pW - vpW, vp.priceToY(va.vah), vpW, vp.priceToY(va.val) - vp.priceToY(va.vah));
      app.sessionVP.forEach((lv) => {
        const y = vp.priceToY(lv.price);
        if (y < -4 || y > pH + 4) return;
        const w = ((lv.bid + lv.ask) / va.maxVol) * vpW;
        ctx.fillStyle = lv.price >= va.val && lv.price <= va.vah ? 'rgba(59,130,246,0.32)' : 'rgba(100,116,139,0.2)';
        ctx.fillRect(pW - w, y - 2, w, 4);
      });
      ctx.font = mono(8.5, 700); ctx.textAlign = 'right';
      for (const [p, lbl, col] of [[va.vah, 'VAH', '#60a5fa'], [va.poc, 'POC', '#f59e0b'], [va.val, 'VAL', '#60a5fa']] as const) {
        const y = vp.priceToY(p);
        ctx.strokeStyle = col; ctx.setLineDash(lbl === 'POC' ? [] : [4, 4]);
        ctx.beginPath(); ctx.moveTo(pW - vpW, y); ctx.lineTo(pW, y); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = col; ctx.fillText(lbl, pW - vpW - 4, y + 3);
      }
    }
  }

  // ---- naked POCs (restored from v9.8)
  if (ind.showNPOC && bars.length > 4) {
    ctx.save();
    ctx.setLineDash([4, 4]); ctx.strokeStyle = 'rgba(245,158,11,0.55)'; ctx.fillStyle = '#f59e0b';
    ctx.font = mono(8.5, 700); ctx.textAlign = 'right';
    let count = 0;
    let minLowAfter = Infinity, maxHighAfter = -Infinity;
    for (let i = bars.length - 1; i >= 0 && count < 6; i--) {
      if (i <= bars.length - 3) {
        const poc = bars[i].pocIdx * tick;
        const touched = poc >= minLowAfter && poc <= maxHighAfter;
        if (!touched) {
          count++;
          const y = vp.priceToY(poc);
          ctx.beginPath(); ctx.moveTo(vp.barToX(i), y); ctx.lineTo(pW, y); ctx.stroke();
          ctx.fillText('nPOC', pW - 4, y - 4);
        }
      }
      minLowAfter = Math.min(minLowAfter, bars[i].low);
      maxHighAfter = Math.max(maxHighAfter, bars[i].high);
    }
    ctx.restore();
  }

  // ---- premium / discount
  const tr = smc.trailing;
  if (ind.smcPDZones && tr && Number.isFinite(tr.top) && Number.isFinite(tr.bot) && tr.top > tr.bot) {
    const x1 = Math.max(0, vp.barToX(Math.min(tr.topIdx, tr.botIdx)));
    const band = (top: number, bot: number, fill: string, lbl: string) => {
      const y1 = vp.priceToY(top), y2 = vp.priceToY(bot);
      ctx.fillStyle = fill; ctx.fillRect(x1, y1, pW - x1, y2 - y1);
      ctx.fillStyle = '#cbd5e1'; ctx.font = mono(9, 700); ctx.textAlign = 'right';
      ctx.fillText(lbl, pW - 8, (y1 + y2) / 2 + 3);
    };
    band(tr.top, 0.95 * tr.top + 0.05 * tr.bot, 'rgba(239,68,68,0.14)', 'Premium');
    band(0.525 * tr.top + 0.475 * tr.bot, 0.525 * tr.bot + 0.475 * tr.top, 'rgba(148,163,184,0.12)', 'Equilibrium');
    band(0.95 * tr.bot + 0.05 * tr.top, tr.bot, 'rgba(16,185,129,0.14)', 'Discount');
  }

  // ---- MTF levels
  const mtf: [number | null, string, string, boolean][] = [];
  if (ind.smcPDHL) mtf.push([app.mtf.pdh, 'PDH', '#38bdf8', false], [app.mtf.pdl, 'PDL', '#38bdf8', false]);
  if (ind.smcPWHL) mtf.push([app.mtf.pwh, 'PWH', '#c084fc', true], [app.mtf.pwl, 'PWL', '#c084fc', true]);
  for (const [p, lbl, col, dashed] of mtf) {
    if (p === null) continue;
    const y = vp.priceToY(p);
    if (y < 4 || y > pH - 4) continue;
    ctx.save();
    ctx.strokeStyle = col; ctx.globalAlpha = 0.75; ctx.setLineDash(dashed ? [6, 4] : [5, 3]);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(pW, y); ctx.stroke();
    ctx.globalAlpha = 1; ctx.fillStyle = col; ctx.font = mono(9, 700); ctx.textAlign = 'left';
    ctx.fillText(`${lbl} ${fmtPrice(p, tick)}`, 8, y - 4);
    ctx.restore();
  }

  // ---- order blocks
  const drawOBs = (list: typeof smc.internalOBs, internal: boolean) => {
    for (const ob of list) {
      const x = vp.barToX(ob.startIdx), y1 = vp.priceToY(ob.top), y2 = vp.priceToY(ob.bot);
      const bull = ob.dir === 'bull';
      ctx.fillStyle = bull ? (internal ? 'rgba(49,121,245,0.18)' : 'rgba(24,72,204,0.24)') : (internal ? 'rgba(247,124,128,0.18)' : 'rgba(178,40,51,0.24)');
      ctx.fillRect(x, y1, pW - x, Math.max(3, y2 - y1));
      if (!internal) { ctx.strokeStyle = bull ? '#3b82f6' : '#ef4444'; ctx.strokeRect(x, y1, pW - x, Math.max(3, y2 - y1)); }
      ctx.fillStyle = bull ? '#93c5fd' : '#fca5a5'; ctx.font = mono(8.5, 700); ctx.textAlign = 'left';
      ctx.fillText(`${internal ? 'iOB' : 'OB'}${bull ? '+' : '-'}`, x + 4, y1 + 10);
    }
  };
  if (ind.smcInternalOB) drawOBs(smc.internalOBs, true);
  if (ind.smcSwingOB) drawOBs(smc.swingOBs, false);

  // ---- FVG / iFVG
  if (ind.showFVG) {
    const ext = ind.fvgExtend === 'right' ? Infinity : Number(ind.fvgExtend) || 1;
    for (const z of smc.fvgs) {
      const x1 = vp.barToX(z.startIdx);
      const x2 = ext === Infinity ? pW : Math.min(pW, vp.barToX(z.startIdx + 1 + ext));
      if (x2 < 0 || x1 > pW) continue;
      const yT = vp.priceToY(z.top), yM = vp.priceToY(z.mid), yB = vp.priceToY(z.bot);
      const bull = z.dir === 'bull';
      ctx.fillStyle = bull ? 'rgba(0,255,104,0.20)' : 'rgba(255,0,8,0.20)';
      ctx.fillRect(x1, yT, Math.max(8, x2 - x1), yM - yT);
      ctx.fillRect(x1, yM, Math.max(8, x2 - x1), yB - yM);
      ctx.strokeStyle = bull ? 'rgba(0,255,104,0.6)' : 'rgba(255,0,8,0.6)';
      ctx.strokeRect(x1, yT, Math.max(8, x2 - x1), yB - yT);
    }
  }
  if (ind.showIFVG) {
    for (const z of smc.ifvgs) {
      const x1 = vp.barToX(z.startIdx), y1 = vp.priceToY(z.top), y2 = vp.priceToY(z.bot);
      const col = z.dir === 'bull' ? '#2dd4bf' : '#c084fc';
      ctx.save();
      ctx.fillStyle = z.dir === 'bull' ? 'rgba(45,212,191,0.14)' : 'rgba(192,132,252,0.14)';
      ctx.strokeStyle = col; ctx.setLineDash([4, 3]);
      ctx.fillRect(x1, y1, pW - x1, Math.max(3, y2 - y1));
      ctx.strokeRect(x1, y1, pW - x1, Math.max(3, y2 - y1));
      ctx.fillStyle = col; ctx.font = mono(8.5, 700); ctx.textAlign = 'left';
      ctx.fillText(z.dir === 'bull' ? 'iFVG+' : 'iFVG-', x1 + 4, y1 + 10);
      ctx.restore();
    }
  }

  // ---- VWAP / Bollinger
  if (ind.showVWAP) {
    const vw = sessionVWAP(bars);
    ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 1.4;
    ctx.beginPath();
    let started = false;
    for (let i = s0; i <= s1; i++) {
      const x = vp.barToX(i), y = vp.priceToY(vw[i]);
      const newDay = i > 0 && Math.floor(bars[i].ts / 86_400_000) !== Math.floor(bars[i - 1].ts / 86_400_000);
      if (!started || newDay) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.lineWidth = 1;
  }
  if (ind.showBB && bars.length >= 20) {
    const up: [number, number][] = [], dn: [number, number][] = [];
    for (let i = Math.max(19, s0); i <= s1; i++) {
      const b = bollingerAt(bars, i, 20, 2);
      if (!b) continue;
      up.push([vp.barToX(i), vp.priceToY(b.upper)]);
      dn.push([vp.barToX(i), vp.priceToY(b.lower)]);
    }
    ctx.strokeStyle = 'rgba(34,211,238,0.45)';
    for (const pts of [up, dn]) {
      ctx.beginPath();
      pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
    }
  }

  // ---- candles / footprint
  const showFP = app.ws.chartStyle === 'footprint' && vp.barW >= 34;
  for (let i = s0; i <= s1; i++) {
    const b = bars[i];
    const cx = vp.barToX(i);
    const up = b.close >= b.open;
    const col = up ? UP : DN;
    const yO = vp.priceToY(b.open), yC = vp.priceToY(b.close), yH = vp.priceToY(b.high), yL = vp.priceToY(b.low);
    ctx.strokeStyle = col; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(cx, yH); ctx.lineTo(cx, yL); ctx.stroke();
    if (showFP) {
      ctx.fillStyle = col;
      ctx.fillRect(cx - vp.barW * 0.44, Math.min(yO, yC), 4, Math.max(1.5, Math.abs(yC - yO)));
      const rowH = clamp(Math.abs(vp.priceToY(b.close) - vp.priceToY(b.close + tick)), 8, 16);
      const cellX = cx - vp.barW * 0.36, cellW = vp.barW * 0.76;
      ctx.font = mono(8.5); ctx.textBaseline = 'middle';
      b.levels.forEach((lv, k) => {
        const y = vp.priceToY(lv.price);
        if (y < -10 || y > pH + 10) return;
        const tot = lv.bid + lv.ask;
        const inten = clamp(tot / Math.max(1e-9, b.pocVol), 0.12, 1);
        const askDom = lv.ask >= lv.bid;
        const a = b.deltaReal ? 0.1 + inten * 0.3 : 0.06 + inten * 0.16; // estimated footprints are drawn fainter
        ctx.fillStyle = askDom ? (dc ? `rgba(59,130,246,${a})` : `rgba(16,185,129,${a})`) : `rgba(239,68,68,${a})`;
        ctx.fillRect(cellX, y - rowH * 0.45, cellW, rowH * 0.9);
        if (k === b.pocIdx) { ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 1; ctx.strokeRect(cellX, y - rowH * 0.45, cellW, rowH * 0.9); }
        if (vp.barW >= 46) {
          const imbBuy = lv.ask > lv.bid * 3 && lv.ask > 0;
          const imbSell = lv.bid > lv.ask * 3 && lv.bid > 0;
          ctx.textAlign = 'right'; ctx.fillStyle = imbSell ? '#fca5a5' : '#cbd5e1';
          ctx.fillText(fmtVol(lv.bid), cx - 2, y);
          ctx.textAlign = 'left'; ctx.fillStyle = imbBuy ? '#67e8f9' : '#cbd5e1';
          ctx.fillText(fmtVol(lv.ask), cx + 2, y);
        }
      });
      ctx.textBaseline = 'alphabetic';
    } else {
      const bw = clamp(vp.barW * 0.62, 2, 28);
      const bx = cx - bw / 2, by = Math.min(yO, yC), bh = Math.max(1.5, Math.abs(yC - yO));
      if (app.ws.chartStyle === 'hollow' && up) { ctx.strokeStyle = col; ctx.strokeRect(bx, by, bw, bh); }
      else { ctx.fillStyle = col; ctx.fillRect(bx, by, bw, bh); }
    }
  }

  // ---- structure, EQH/EQL, sweeps, swing labels, strong/weak
  for (const st of smc.structures) {
    if ((st.scope === 'internal' && !ind.smcInternals) || (st.scope === 'swing' && !ind.smcSwings)) continue;
    const x1 = vp.barToX(st.idx1), x2 = vp.barToX(st.idx2), y = vp.priceToY(st.level);
    if (x2 < 0 || x1 > pW) continue;
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = st.dir === 'bull' ? '#089981' : '#f23645';
    ctx.lineWidth = st.scope === 'internal' ? 1 : 1.4;
    if (st.scope === 'internal') ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke();
    ctx.font = mono(st.scope === 'internal' ? 8.5 : 9.5, 700); ctx.textAlign = 'center';
    ctx.fillText(st.tag, (x1 + x2) / 2, st.dir === 'bull' ? y - 4 : y + 11);
    ctx.restore();
  }
  if (ind.smcEqHL) {
    for (const eq of smc.eqLevels) {
      const x1 = vp.barToX(eq.idx1), x2 = vp.barToX(eq.idx2), y = vp.priceToY(eq.level);
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = eq.dir === 'bull' ? '#089981' : '#f23645';
      ctx.setLineDash([2, 3]);
      ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke();
      ctx.font = mono(8.5, 700); ctx.textAlign = 'center';
      ctx.fillText(eq.label, (x1 + x2) / 2, eq.dir === 'bull' ? y + 11 : y - 4);
      ctx.restore();
    }
  }
  if (ind.showSweeps) {
    ctx.font = mono(8.5, 700); ctx.textAlign = 'center';
    for (const sw of smc.sweeps) {
      if (sw.idx < s0 || sw.idx > s1) continue;
      const b = bars[sw.idx];
      const x = vp.barToX(sw.idx);
      ctx.fillStyle = sw.dir === 'bull' ? '#34d399' : '#f87171';
      if (sw.dir === 'bull') ctx.fillText('SWEEP ▲', x, vp.priceToY(b.low) + 12);
      else ctx.fillText('SWEEP ▼', x, vp.priceToY(b.high) - 6);
    }
  }
  if (ind.smcSwingLabels) {
    ctx.font = mono(9, 700); ctx.textAlign = 'center';
    for (const sl of smc.swingLabels) {
      const x = vp.barToX(sl.idx), y = vp.priceToY(sl.price);
      ctx.fillStyle = sl.dir === 'bull' ? '#089981' : '#f23645';
      ctx.fillText(sl.text, x, sl.dir === 'bull' ? y + 13 : y - 7);
    }
  }
  if (ind.smcStrongWeak && tr && Number.isFinite(tr.top) && Number.isFinite(tr.bot)) {
    const sw = (idx: number, price: number, lbl: string, col: string, above: boolean) => {
      const x1 = vp.barToX(idx), y = vp.priceToY(price);
      ctx.strokeStyle = col; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(pW, y); ctx.stroke();
      ctx.fillStyle = col; ctx.font = mono(9, 700); ctx.textAlign = 'right';
      ctx.fillText(lbl, pW - 6, above ? y - 5 : y + 11);
    };
    sw(tr.topIdx, tr.top, smc.swingTrend === -1 ? 'Strong High' : 'Weak High', '#f23645', true);
    sw(tr.botIdx, tr.bot, smc.swingTrend === 1 ? 'Strong Low' : 'Weak Low', '#089981', false);
  }

  // ---- AR(3) forecast
  if (ind.showAR && app.ar.ready) {
    const li = bars.length - 1;
    ctx.save();
    ctx.setLineDash([4, 3]); ctx.lineWidth = 1.6;
    ctx.strokeStyle = app.ar.slope >= 0 ? '#22d3ee' : '#f43f5e';
    ctx.beginPath(); ctx.moveTo(vp.barToX(li), vp.priceToY(bars[li].close));
    app.ar.forecast.forEach((p, k) => ctx.lineTo(vp.barToX(li + k + 1), vp.priceToY(p)));
    ctx.stroke();
    ctx.restore();
  }

  // ---- user drawings (timestamp-anchored → synced across timeframes)
  for (const d of app.drawings) drawDrawing(ctx, d, bars, vp, durMs, tick, d.id === app.selectedDrawingId);
  if (app.draft) drawDrawing(ctx, app.draft, bars, vp, durMs, tick, false);

  // ---- position, orders, alerts
  const sym = app.ws.symbol;
  const ov = app.dragOverride;
  const line = (p: number, label: string, col: string, dash: number[] = []) => {
    const y = vp.priceToY(p);
    if (y < -10 || y > pH + 10) return;
    ctx.save();
    ctx.strokeStyle = col; ctx.setLineDash(dash); ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(pW, y); ctx.stroke();
    ctx.setLineDash([]);
    if (label) {
      ctx.font = mono(9.5, 700);
      const tw = ctx.measureText(label).width + 10;
      ctx.fillStyle = col; ctx.fillRect(pW - tw - 6, y - 8, tw, 16);
      ctx.fillStyle = '#0b0b0e'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(label, pW - tw / 2 - 6, y);
    }
    ctx.restore();
  };
  const positions = app.positionsHere();
  for (const pos of positions) {
    const tag = positions.length > 1 ? ` ${pos.side.toUpperCase()}` : '';
    const u = unrealized(pos, app.lastPrice) + pos.realizedPartial;
    const r = pos.riskUsd ? ` ${u >= 0 ? '+' : ''}${(u / pos.riskUsd).toFixed(2)}R` : '';
    line(pos.entry, `${pos.side.toUpperCase()} ${pos.qty} @ ${fmtPrice(pos.entry, tick)}${r}`, pos.side === 'long' ? '#10b981' : '#ef4444');
    const mine = ov?.side === pos.side;
    const sl = mine && ov?.sl !== undefined ? ov.sl : pos.sl, tp = mine && ov?.tp !== undefined ? ov.tp : pos.tp;
    const trailing = pos.trail?.active ? ' · TRAILING' : '';
    if (sl !== null && sl !== undefined) line(sl, `↕ SL${tag} ${fmtPrice(sl, tick)}${trailing}${app.execMode === 'live' ? ' · on Bybit' : ''}`, sl === pos.entry ? '#94a3b8' : '#ef4444', [5, 3]);
    if (tp !== null && tp !== undefined) line(tp, `↕ TP${tag} ${fmtPrice(tp, tick)}`, '#10b981', [5, 3]);
    if (pos.tp1 && !pos.tp1.done) line(pos.tp1.price, `TP1 ${pos.tp1.qty} @ ${fmtPrice(pos.tp1.price, tick)}`, '#34d399', [2, 4]);
    if (pos.trail && !pos.trail.active && pos.trail.actPrice) line(pos.trail.actPrice, `trail starts ${fmtPrice(pos.trail.actPrice, tick)}`, '#64748b', [1, 4]);
  }

  // ---- drag-to-place ticket
  const tk = app.ticket;
  if (tk) {
    const xL = Math.max(0, vp.barToX(bars.length - 12)), xR = pW;
    const yE = vp.priceToY(tk.entry), yS = vp.priceToY(tk.sl), yT = vp.priceToY(tk.tp);
    ctx.fillStyle = 'rgba(239,68,68,0.16)'; ctx.fillRect(xL, Math.min(yE, yS), xR - xL, Math.abs(yS - yE));
    ctx.fillStyle = 'rgba(16,185,129,0.16)'; ctx.fillRect(xL, Math.min(yE, yT), xR - xL, Math.abs(yT - yE));
    const risk = Math.abs(tk.entry - tk.sl), rr = risk > 0 ? Math.abs(tk.tp - tk.entry) / risk : 0;
    const pct = (v: number) => `${((v / tk.entry) * 100).toFixed(2)}%`;
    line(tk.entry, `${tk.side === 'long' ? '▲ LONG' : '▼ SHORT'} entry ${fmtPrice(tk.entry, tick)}`, tk.side === 'long' ? '#10b981' : '#ef4444');
    line(tk.sl, `↕ SL ${fmtPrice(tk.sl, tick)} (−${pct(risk)})`, '#ef4444', [6, 3]);
    line(tk.tp, `↕ TP ${fmtPrice(tk.tp, tick)} (+${pct(Math.abs(tk.tp - tk.entry))}) · ${rr.toFixed(2)}R`, '#10b981', [6, 3]);
  }
  for (const o of app.broker.orders) {
    if (o.symbol !== sym) continue;
    const p = ov?.orderId === o.id && ov.orderPrice !== undefined ? ov.orderPrice : o.price;
    line(p, `↕ ${o.side.toUpperCase()} LMT ${o.qty} @ ${fmtPrice(p, tick)}`, '#f59e0b', [3, 3]);
  }
  for (const a of app.ws.alerts) {
    if (a.symbol === sym && !a.triggered) line(a.price, `🔔 ${fmtPrice(a.price, tick)}`, '#c084fc', [2, 3]);
  }

  // ---- last price & crosshair
  const yLast = vp.priceToY(app.lastPrice);
  ctx.save();
  ctx.setLineDash([2, 2]); ctx.strokeStyle = 'rgba(34,211,238,0.6)';
  ctx.beginPath(); ctx.moveTo(0, yLast); ctx.lineTo(pW, yLast); ctx.stroke();
  ctx.restore();
  const hx = app.hoverX, hy = app.hoverY;
  const hovering = hx >= 0 && hx <= pW && hy >= 0 && hy <= pH;
  if (hovering) {
    ctx.save();
    ctx.setLineDash([3, 3]); ctx.strokeStyle = 'rgba(148,163,184,0.4)';
    ctx.beginPath(); ctx.moveTo(hx, 0); ctx.lineTo(hx, pH); ctx.moveTo(0, hy); ctx.lineTo(pW, hy); ctx.stroke();
    ctx.restore();
  }
  if (app.chartNotice) {
    ctx.fillStyle = 'rgba(11,11,14,0.75)'; ctx.fillRect(pW / 2 - 180, 40, 360, 26);
    ctx.fillStyle = '#fbbf24'; ctx.font = mono(11, 700); ctx.textAlign = 'center';
    ctx.fillText(app.chartNotice, pW / 2, 57);
  }
  if (app.replay.active) {
    ctx.fillStyle = '#f59e0b'; ctx.font = mono(10, 800); ctx.textAlign = 'right';
    ctx.fillText(`REPLAY ${app.replay.idx}/${app.replay.full.length}`, pW - 8, 18);
  }
  ctx.restore();

  drawAxes(ctx, app, W, H, pW, pH, yLast, hovering ? hy : -1);

  // ---- HUD
  const hIdx = clamp(Math.round(vp.xToBar(hovering ? hx : vp.barToX(bars.length - 1))), 0, bars.length - 1);
  const hb = bars[hIdx];
  hud.sym.textContent = `${sym} · ${app.ws.barParam}`;
  const sess = classifySession(hb.ts);
  hud.session.textContent = sess === 'OFF' ? 'AFTER HOURS' : sess;
  hud.ohlc.textContent = `O ${fmtPrice(hb.open, tick)}  H ${fmtPrice(hb.high, tick)}  L ${fmtPrice(hb.low, tick)}  C ${fmtPrice(hb.close, tick)}  V ${fmtVol(hb.vol)}`;
  hud.delta.innerHTML = `Δ <b class="${hb.delta >= 0 ? 'txt-green' : 'txt-red'}">${hb.delta >= 0 ? '+' : ''}${fmtVol(hb.delta)}</b>${hb.deltaReal ? '' : ' <span class="txt-muted">(est.)</span>'} · CVD <b class="txt-cyan">${fmtVol(hb.cvdClose)}</b>`;
  const tk2 = app.ticker;
  const bits: string[] = [];
  if (tk2?.fundingRate !== null && tk2?.fundingRate !== undefined) {
    const f = tk2.fundingRate * 100;
    const mins = tk2.nextFundingTime ? Math.max(0, Math.round((tk2.nextFundingTime - Date.now()) / 60_000)) : null;
    bits.push(`Funding <b class="${f >= 0 ? 'txt-green' : 'txt-red'}">${f >= 0 ? '+' : ''}${f.toFixed(4)}%</b>${mins !== null ? ` in ${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}` : ''}`);
  }
  if (tk2?.openInterestValue) bits.push(`OI <b class="txt-amber">$${fmtVol(tk2.openInterestValue)}</b>`);
  if (app.oiSeries.length > 12) {
    const a = app.oiSeries[app.oiSeries.length - 13].oi, b = app.oiSeries[app.oiSeries.length - 1].oi;
    if (a > 0) { const c = ((b - a) / a) * 100; bits.push(`ΔOI(12) <b class="${c >= 0 ? 'txt-green' : 'txt-red'}">${c >= 0 ? '+' : ''}${c.toFixed(2)}%</b>`); }
  }
  if (!app.isSim) bits.push(`<span class="txt-muted">${app.realBars}/${bars.length} bars real orderflow</span>`);
  hud.derivs.innerHTML = bits.join(' · ');
  if (!app.ar.ready) { hud.ar.textContent = 'AR(3): WARMUP'; hud.ar.className = 'badge badge-amber'; }
  else {
    const pct = (app.ar.slope * 100).toFixed(2);
    hud.ar.textContent = `AR(3): ${app.ar.regime} (${app.ar.slope >= 0 ? '+' : ''}${pct}%)`;
    hud.ar.className = `badge ${app.ar.slope >= 0 ? 'badge-green' : 'badge-red'}`;
  }
}

function drawAxes(ctx: CanvasRenderingContext2D, app: App, W: number, H: number, pW: number, pH: number, yLast: number, hoverY: number) {
  const vp = app.vp, tick = app.tick, bars = app.bars;
  const mono = (sz: number, w = 400) => `${w} ${sz}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
  ctx.strokeStyle = '#262634'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(pW + 0.5, 0); ctx.lineTo(pW + 0.5, H); ctx.stroke();
  ctx.fillStyle = '#0e0e14'; ctx.fillRect(0, pH, W, AXIS_B);
  ctx.beginPath(); ctx.moveTo(0, pH + 0.5); ctx.lineTo(W, pH + 0.5); ctx.stroke();

  if (bars.length) {
    ctx.fillStyle = '#64748b'; ctx.font = mono(9.5); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const [s0, s1] = vp.visibleRange(bars.length);
    const step = Math.max(1, Math.ceil(76 / vp.barW));
    for (let i = s0 - (s0 % step); i <= s1; i += step) {
      if (i < 0) continue;
      const x = vp.barToX(i);
      if (x < 24 || x > pW - 24) continue;
      ctx.fillText(hhmm(bars[i].ts), x, pH + 11);
    }
    ctx.textAlign = 'right'; ctx.fillStyle = '#475569';
    ctx.fillText(tzLabel(), W - 6, pH + 11);
  }
  if (yLast >= 0 && yLast <= pH && bars.length) {
    ctx.fillStyle = '#22d3ee'; ctx.fillRect(pW + 1, yLast - 8, W - pW - 2, 16);
    ctx.fillStyle = '#0b0b0e'; ctx.font = mono(10, 700); ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(fmtPrice(app.lastPrice, tick), pW + 5, yLast);
  }
  if (hoverY >= 0) {
    ctx.fillStyle = '#334155'; ctx.fillRect(pW + 1, hoverY - 8, W - pW - 2, 16);
    ctx.fillStyle = '#e2e8f0'; ctx.font = mono(10, 700); ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(fmtPrice(vp.yToPrice(hoverY), tick), pW + 5, hoverY);
  }
}

export function renderCVD(app: App, cv: HTMLCanvasElement) {
  const ctx = prepCanvas(cv);
  if (!ctx) return;
  const W = cv.clientWidth, H = cv.clientHeight;
  ctx.fillStyle = '#0c0c10'; ctx.fillRect(0, 0, W, H);
  const bars = app.bars;
  if (!bars.length) return;
  const vp = app.vp, pW = vp.plotW;
  const [s0, s1] = vp.visibleRange(bars.length);
  let hi = -Infinity, lo = Infinity;
  for (let i = s0; i <= s1; i++) { hi = Math.max(hi, bars[i].cvdHigh); lo = Math.min(lo, bars[i].cvdLow); }
  const pad = Math.max(1e-9, (hi - lo) * 0.12);
  hi += pad; lo -= pad;
  const y = (v: number) => 14 + ((hi - v) / Math.max(1e-9, hi - lo)) * (H - 22);
  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, pW, H); ctx.clip();
  const bw = clamp(vp.barW * 0.52, 2, 20);
  for (let i = s0; i <= s1; i++) {
    const b = bars[i], x = vp.barToX(i);
    const col = b.cvdClose >= b.cvdOpen ? '#22d3ee' : '#f43f5e';
    ctx.globalAlpha = b.deltaReal ? 1 : 0.4;
    ctx.strokeStyle = col;
    ctx.beginPath(); ctx.moveTo(x, y(b.cvdHigh)); ctx.lineTo(x, y(b.cvdLow)); ctx.stroke();
    ctx.fillStyle = col;
    ctx.fillRect(x - bw / 2, Math.min(y(b.cvdOpen), y(b.cvdClose)), bw, Math.max(1.5, Math.abs(y(b.cvdClose) - y(b.cvdOpen))));
  }
  // open interest overlay (own scale)
  if (app.ws.ind.showOI && app.oiSeries.length > 2 && !app.isSim) {
    const durMs = avgBarMs(bars, app.tfMs);
    const pts = app.oiSeries.map((o) => ({ x: vp.barToX(timeToBarIdx(bars, o.ts, durMs)), v: o.oi })).filter((p) => p.x >= -20 && p.x <= pW + 20);
    if (pts.length > 1) {
      const hi2 = Math.max(...pts.map((p) => p.v)), lo2 = Math.min(...pts.map((p) => p.v));
      const yy = (v: number) => 14 + ((hi2 - v) / Math.max(1e-9, hi2 - lo2)) * (H - 22);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = 'rgba(245,158,11,0.85)'; ctx.lineWidth = 1.3;
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(p.x, yy(p.v)) : ctx.moveTo(p.x, yy(p.v))));
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.fillStyle = '#f59e0b'; ctx.font = '700 9px ui-monospace, monospace'; ctx.textAlign = 'right';
      ctx.fillText(`OI ${fmtVol(pts[pts.length - 1].v)}`, pW - 6, 12);
    }
  }
  ctx.restore();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = '#262634';
  ctx.beginPath(); ctx.moveTo(pW + 0.5, 0); ctx.lineTo(pW + 0.5, H); ctx.stroke();
  ctx.fillStyle = '#22d3ee'; ctx.font = '700 9.5px ui-monospace, monospace'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(fmtVol(app.cvd), pW + 6, clamp(y(app.cvd), 8, H - 8));
}

export interface HudEls { sym: HTMLElement; session: HTMLElement; ohlc: HTMLElement; delta: HTMLElement; ar: HTMLElement; derivs: HTMLElement; }
