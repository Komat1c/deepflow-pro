/**
 * Secondary chart for 2/4-chart layouts: candles + key SMC overlays + VWAP on its own symbol/timeframe,
 * with its own live trade stream. View-only — double-click it to make it the main chart.
 */
import type { Asset, Bar, Category } from '../core/types';
import { clamp, fmtPrice, hhmm, roundTick } from '../core/util';
import { applyTrade, BYBIT_INTERVAL, createBar, generateSyntheticBars, klinesToBars, TF_MS } from '../data/bars';
import { fetchKlines, PublicStream } from '../data/bybitPublic';
import { sessionVWAP } from '../engine/indicators';
import { analyzeSMC, DEFAULT_SMC, SmcResult } from '../engine/smc';
import { Viewport } from './viewport';

export interface MiniHost { asset(s: string, c: Category): Asset; isSim(): boolean; }
export interface MiniConfig { symbol: string; category: Category; tf: string; }

export class MiniChart {
  bars: Bar[] = [];
  cvd = 0;
  last = 0;
  vp = new Viewport();
  dirty = true;
  status = '';
  private stream: PublicStream | null = null;
  private simTimer = 0;
  private seq = 0;
  private smcCache: { key: string; at: number; res: SmcResult } | null = null;

  constructor(public cfg: MiniConfig, private host: MiniHost) { this.vp.barW = 9; }

  get tfMs() { return TF_MS[this.cfg.tf] ?? 300_000; }
  get tick() { return this.host.asset(this.cfg.symbol, this.cfg.category).tick; }

  async load(): Promise<void> {
    const seq = ++this.seq;
    this.stop();
    const a = this.host.asset(this.cfg.symbol, this.cfg.category);
    const sim = this.host.isSim() || this.cfg.category === 'sim';
    try {
      if (sim) {
        const g = generateSyntheticBars(a.price || 100, a.tick, this.tfMs, 150);
        this.bars = g.bars; this.cvd = g.cvd;
      } else {
        const rows = await fetchKlines(this.cfg.symbol, this.cfg.category as 'linear' | 'spot', BYBIT_INTERVAL[this.cfg.tf] ?? '5', 200);
        if (seq !== this.seq) return;
        const r = klinesToBars(rows, a.tick, this.tfMs, { dropForming: false });
        this.bars = r.bars; this.cvd = r.cvd;
      }
      this.status = '';
    } catch (err) {
      this.bars = [];
      this.status = `Load failed: ${(err as Error).message}`;
    }
    this.last = this.bars.at(-1)?.close ?? a.price;
    this.vp.minSpan = this.tick * 4;
    this.vp.scrollToEnd(this.bars.length);
    this.vp.autoY = true;
    this.smcCache = null;
    this.start(sim);
    this.dirty = true;
  }

  private start(sim: boolean) {
    if (sim) {
      this.simTimer = window.setInterval(() => {
        if (document.hidden) return;
        const t = this.tick;
        const dir = Math.random() > 0.49 ? 1 : -1;
        this.onTrade(Math.max(t * 10, roundTick(this.last + dir * t * (Math.random() < 0.2 ? 2 : 1), t)), +(0.4 + Math.random() * 5).toFixed(2), dir > 0, Date.now());
      }, 500);
      return;
    }
    this.stream = new PublicStream(this.cfg.category === 'spot' ? 'spot' : 'linear', this.cfg.symbol, {
      onTrade: (p, s, b, t) => this.onTrade(p, s, b, t),
      onBook: () => {},
      onStatus: (s) => { this.status = s === 'live' ? '' : s; this.dirty = true; }
    }, { orderbook: false });
    this.stream.start();
  }

  stop() {
    this.stream?.stop(); this.stream = null;
    window.clearInterval(this.simTimer);
  }

  onTrade(price: number, size: number, isBuy: boolean, ts: number) {
    const tick = this.tick;
    const p = roundTick(price, tick);
    this.last = p;
    let bar = this.bars[this.bars.length - 1];
    if (!bar || Math.floor(ts / this.tfMs) > Math.floor(bar.ts / this.tfMs)) {
      bar = createBar(p, Math.floor(ts / this.tfMs) * this.tfMs, tick, this.cvd, true);
      this.bars.push(bar);
      if (this.bars.length > 400) this.bars.shift();
      if (this.vp.isAtEnd(this.bars.length)) this.vp.scrollToEnd(this.bars.length);
    }
    this.cvd = applyTrade(bar, p, size, isBuy, tick, this.cvd);
    this.dirty = true;
  }

  private smc(): SmcResult {
    const key = `${this.bars.length}|${this.bars.at(-1)?.ts}`;
    const now = performance.now();
    if (this.smcCache && this.smcCache.key === key && now - this.smcCache.at < 1500) return this.smcCache.res;
    const res = analyzeSMC(this.bars, { ...DEFAULT_SMC, swingLen: 12 });
    this.smcCache = { key, at: now, res };
    return res;
  }

  render(cv: HTMLCanvasElement) {
    this.dirty = false;
    const W = cv.clientWidth, H = cv.clientHeight;
    if (W < 40 || H < 40) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.floor(W * dpr) || cv.height !== Math.floor(H * dpr)) { cv.width = Math.floor(W * dpr); cv.height = Math.floor(H * dpr); }
    const ctx = cv.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const vp = this.vp;
    vp.width = W; vp.height = H;
    ctx.fillStyle = '#0b0b0e';
    ctx.fillRect(0, 0, W, H);
    const bars = this.bars;
    const tick = this.tick;
    const pW = vp.plotW, pH = vp.plotH;
    ctx.font = '9.5px ui-monospace, monospace';
    if (!bars.length) {
      ctx.fillStyle = '#94a3b8'; ctx.textAlign = 'center';
      ctx.fillText(this.status || 'Loading…', W / 2, H / 2);
      return;
    }
    if (vp.autoY) vp.fitY(bars, tick);
    const [s0, s1] = vp.visibleRange(bars.length);

    // grid labels
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    for (let g = 1; g <= 4; g++) {
      const y = (pH / 5) * g;
      ctx.strokeStyle = 'rgba(38,38,52,0.5)';
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(pW, y); ctx.stroke();
      ctx.fillStyle = '#64748b'; ctx.fillText(fmtPrice(vp.yToPrice(y), tick), pW + 5, y);
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(0, 0, pW, pH); ctx.clip();
    const smc = this.smc();
    for (const z of smc.fvgs) {
      const x1 = vp.barToX(z.startIdx), y1 = vp.priceToY(z.top), y2 = vp.priceToY(z.bot);
      ctx.fillStyle = z.dir === 'bull' ? 'rgba(0,255,104,0.16)' : 'rgba(255,0,8,0.16)';
      ctx.fillRect(x1, y1, Math.min(pW, vp.barToX(z.startIdx + 3)) - x1, y2 - y1);
    }
    for (const ob of smc.internalOBs) {
      const x = vp.barToX(ob.startIdx);
      ctx.fillStyle = ob.dir === 'bull' ? 'rgba(49,121,245,0.16)' : 'rgba(247,124,128,0.16)';
      ctx.fillRect(x, vp.priceToY(ob.top), pW - x, Math.max(2, vp.priceToY(ob.bot) - vp.priceToY(ob.top)));
    }
    const vw = sessionVWAP(bars);
    ctx.strokeStyle = 'rgba(245,158,11,0.8)'; ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let i = s0; i <= s1; i++) { const x = vp.barToX(i), y = vp.priceToY(vw[i]); i === s0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
    ctx.stroke();
    for (let i = s0; i <= s1; i++) {
      const b = bars[i], cx = vp.barToX(i), up = b.close >= b.open;
      const col = up ? '#3b82f6' : '#ef4444';
      ctx.strokeStyle = col; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(cx, vp.priceToY(b.high)); ctx.lineTo(cx, vp.priceToY(b.low)); ctx.stroke();
      const bw = clamp(vp.barW * 0.62, 1.5, 18);
      ctx.fillStyle = col;
      ctx.fillRect(cx - bw / 2, Math.min(vp.priceToY(b.open), vp.priceToY(b.close)), bw, Math.max(1, Math.abs(vp.priceToY(b.close) - vp.priceToY(b.open))));
    }
    for (const st of smc.structures) {
      if (st.scope !== 'swing') continue;
      const x1 = vp.barToX(st.idx1), x2 = vp.barToX(st.idx2), y = vp.priceToY(st.level);
      ctx.strokeStyle = ctx.fillStyle = st.dir === 'bull' ? '#089981' : '#f23645';
      ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke();
      ctx.font = '700 8.5px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
      ctx.fillText(st.tag, (x1 + x2) / 2, y - 3);
    }
    const yl = vp.priceToY(this.last);
    ctx.setLineDash([2, 2]); ctx.strokeStyle = 'rgba(34,211,238,0.6)';
    ctx.beginPath(); ctx.moveTo(0, yl); ctx.lineTo(pW, yl); ctx.stroke(); ctx.setLineDash([]);
    ctx.restore();
    ctx.fillStyle = '#22d3ee'; ctx.fillRect(pW + 1, yl - 7, W - pW - 2, 14);
    ctx.fillStyle = '#0b0b0e'; ctx.font = '700 9.5px ui-monospace, monospace'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(fmtPrice(this.last, tick), pW + 4, yl);
    ctx.fillStyle = '#475569'; ctx.font = '9px ui-monospace, monospace'; ctx.textAlign = 'center';
    const step = Math.max(1, Math.ceil(70 / vp.barW));
    for (let i = s0 - (s0 % step); i <= s1; i += step) {
      if (i < 0) continue;
      const x = vp.barToX(i);
      if (x > 20 && x < pW - 20) ctx.fillText(hhmm(bars[i].ts), x, pH + 11);
    }
    if (this.status) { ctx.fillStyle = '#fbbf24'; ctx.textAlign = 'right'; ctx.fillText(this.status, pW - 6, 12); }
  }

  bind(cv: HTMLCanvasElement, onActivate: () => void) {
    let drag: { x0: number; r0: number } | null = null;
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const x = e.offsetX;
      const before = this.vp.xToBar(x);
      this.vp.barW = clamp(this.vp.barW * (e.deltaY < 0 ? 1.12 : 0.89), 2, 60);
      this.vp.rightBarIdx = before + (this.vp.plotW - x) / this.vp.barW;
      this.dirty = true;
    }, { passive: false });
    cv.addEventListener('mousedown', (e) => { drag = { x0: e.offsetX, r0: this.vp.rightBarIdx }; });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const r = cv.getBoundingClientRect();
      this.vp.rightBarIdx = drag.r0 - (e.clientX - r.left - drag.x0) / this.vp.barW;
      this.dirty = true;
    });
    window.addEventListener('mouseup', () => { drag = null; });
    cv.addEventListener('dblclick', onActivate);
  }
}
