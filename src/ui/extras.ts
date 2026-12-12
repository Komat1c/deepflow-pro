import type { App } from '../app/App';
import { esc, fmtPrice, fmtUsd, hhmmss } from '../core/util';
import { MAJORS } from '../app/App';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const PRESET_NAMES: Record<string, string> = {
  all: 'All setups', smc_reversal: 'SMC reversal', of_absorption: 'Absorption / OB', ifvg_momentum: 'iFVG momentum', vol_squeeze: 'Squeeze / RVOL'
};

/** Floating order ticket next to the drag-to-place zone. */
export function renderTicket(app: App) {
  const el = $('ticketPanel');
  const t = app.ticket;
  document.documentElement.classList.toggle('ticket-open', !!t);
  if (!t) { el.classList.add('hidden'); return; }
  const tick = app.tick;
  const risk = Math.abs(t.entry - t.sl);
  const rr = risk > 0 ? Math.abs(t.tp - t.entry) / risk : 0;
  const lim = app.sizer(t.side, risk, t.entry);
  const mktRisk = Math.abs(app.lastPrice - t.sl);
  const mktOk = t.side === 'long' ? t.sl < app.lastPrice : t.sl > app.lastPrice;
  const mkt = mktOk ? app.sizer(t.side, mktRisk, app.lastPrice) : null;
  const marketable = t.side === 'long' ? t.entry >= app.lastPrice : t.entry <= app.lastPrice;
  el.innerHTML = `
    <div class="row-between"><b class="${t.side === 'long' ? 'txt-green' : 'txt-red'}">${t.side === 'long' ? '▲ LONG' : '▼ SHORT'} ticket</b><button class="btn btn-xs" data-tk="close">✕</button></div>
    <div class="kv"><span class="txt-dim">Entry</span><span>${fmtPrice(t.entry, tick)}</span></div>
    <div class="kv"><span class="txt-dim">Stop</span><span class="txt-red">${fmtPrice(t.sl, tick)}</span></div>
    <div class="kv"><span class="txt-dim">Target</span><span class="txt-green">${fmtPrice(t.tp, tick)} · ${rr.toFixed(2)}R</span></div>
    <div class="kv"><span class="txt-dim">Qty / risk</span><span>${lim.qty} · ${fmtUsd(lim.riskUsd)}</span></div>
    ${lim.reason ? `<div class="txt-amber tiny">${esc(lim.reason)}</div>` : ''}
    ${marketable ? '<div class="txt-amber tiny">Entry is through the market — the limit fills immediately.</div>' : ''}
    <div class="grid2">
      <button class="btn btn-xs btn-primary center" data-tk="limit">Limit @ entry</button>
      <button class="btn btn-xs ${t.side === 'long' ? 'btn-buy' : 'btn-sell'} center" data-tk="market" ${mkt ? '' : 'disabled'} title="${mkt ? `Qty ${mkt.qty} at market` : 'Stop is past the current price'}">Market now</button>
    </div>
    <div class="txt-muted tiny">Drag the entry/stop/target lines to adjust. ${app.ws.manage.tp1On ? `TP1 at ${app.ws.manage.tp1R}R` : ''}${app.ws.manage.trailOn ? ' · trailing on' : ''}</div>`;
  const y = Math.max(8, Math.min(app.vp.plotH - 230, app.vp.priceToY(t.entry) - 110));
  el.style.top = `${y}px`;
  el.style.left = `${Math.max(8, app.vp.plotW - 470)}px`;
  el.classList.remove('hidden');
}

export function bindTicket(app: App) {
  $('ticketPanel').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-tk]');
    if (!b) return;
    const a = b.dataset.tk;
    if (a === 'close') { app.ticket = null; renderTicket(app); app.chartDirty = true; }
    else app.placeTicket(a as 'limit' | 'market');
  });
}

export function renderBacktest(app: App) {
  const bt = app.backtest;
  $('btProgBar').style.width = `${bt.running ? bt.progress : bt.stats.length ? 100 : 0}%`;
  ($('runBacktestBtn') as HTMLButtonElement).disabled = bt.running;
  $('btStatus').textContent = bt.running
    ? `Running… ${bt.progress}%`
    : bt.ranAt ? `${bt.source} · ${bt.symbols} symbols · ${bt.bars.toLocaleString()} bars · ${bt.tf}${bt.htf ? ` + ${bt.htf} filter` : ''} · ${hhmmss(bt.ranAt)}` : `Will test ${app.isSim || app.ws.scanner.universe === 'majors' ? MAJORS.length : app.ws.scanner.universe === 'top30' ? 30 : 60} symbols on ${app.ws.scanner.tf}`;
  if (!bt.stats.length) { $('btResults').innerHTML = ''; return; }
  const c = (v: number, d = 2, suf = '%') => `<span class="${v >= 0 ? 'txt-green' : 'txt-red'}">${v >= 0 ? '+' : ''}${v.toFixed(d)}${suf}</span>`;
  $('btResults').innerHTML = `<table class="bt-tbl"><thead><tr>
      <th>Preset</th><th>Signals</th><th>Win% (20 bars)</th><th>Avg +1</th><th>Avg +5</th><th>Avg +20</th><th>MFE / MAE (ATR)</th><th>1.5 ATR before −1 ATR</th>
    </tr></thead><tbody>${bt.stats.map((s) => `<tr>
      <td class="txt-cyan">${PRESET_NAMES[s.preset] ?? s.preset}</td><td>${s.n}</td>
      <td>${s.n ? `${s.winRate.toFixed(0)}%` : '—'}</td><td>${s.n ? c(s.avg1, 3) : '—'}</td><td>${s.n ? c(s.avg5, 3) : '—'}</td><td>${s.n ? c(s.avg20, 3) : '—'}</td>
      <td>${s.n ? `${s.mfeAtr.toFixed(2)} / ${s.maeAtr.toFixed(2)}` : '—'}</td>
      <td>${s.resolved ? `${s.tgtFirstRate.toFixed(0)}% <span class="txt-muted">(${s.resolved})</span>` : '—'}</td>
    </tr>`).join('')}</tbody></table>
    <div class="note">Returns are signed in the signal's direction, before fees and slippage. "1.5 ATR before −1 ATR" ≈ the hit rate of a 1.5R target with a 1 ATR stop; above 40% is break-even before costs. ${bt.source.startsWith('SIM') ? '<b class="txt-amber">SIM data is random — switch to a Bybit feed for meaningful results.</b>' : ''}</div>`;
}

/** Build the chart grid for 1/2/4 layouts. */
export function renderLayout(app: App) {
  const grid = $('chartGrid');
  const mode = app.ws.layout.mode;
  grid.className = `chart-grid ${mode === '2' ? 'l2' : mode === '4' ? 'l4' : ''}`;
  grid.querySelectorAll('.mini-pane').forEach((n) => n.remove());
  app.minis.forEach((m, i) => {
    const cell = document.createElement('div');
    cell.className = 'mini-pane';
    cell.innerHTML = `<div class="mini-hdr">
        <button class="btn" data-mini-sym="${i}" title="Change symbol">${esc(m.cfg.symbol)} ▾</button>
        <select data-mini-tf="${i}">${['1m', '5m', '15m', '1H', '4H'].map((t) => `<option ${t === m.cfg.tf ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <button class="btn push" data-mini-main="${i}" title="Swap with the main chart (or double-click the chart)">⇱ Main</button>
      </div><canvas></canvas>`;
    grid.appendChild(cell);
    const cv = cell.querySelector('canvas')!;
    m.bind(cv, () => app.promoteMini(i));
    m.dirty = true;
    (cell as any)._mini = m;
  });
  app.renderMinis = () => {
    grid.querySelectorAll<HTMLElement>('.mini-pane').forEach((cell) => {
      const m = (cell as any)._mini;
      if (m?.dirty) m.render(cell.querySelector('canvas')!);
    });
  };
  app.chartDirty = true;
}

export function applyPanelSizes(app: App) {
  $('rightPanel').style.width = `${app.ws.layout.rightWidth}px`;
  $('cvdPane').style.height = `${app.ws.layout.cvdHeight}px`;
}

export function bindSplitters(app: App) {
  const drag = (handle: HTMLElement, onMove: (dx: number, dy: number, start: { w: number; h: number }) => void) => {
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const x0 = e.clientX, y0 = e.clientY;
      const start = { w: app.ws.layout.rightWidth, h: app.ws.layout.cvdHeight };
      const move = (ev: MouseEvent) => { onMove(ev.clientX - x0, ev.clientY - y0, start); applyPanelSizes(app); app.chartDirty = true; for (const m of app.minis) m.dirty = true; };
      const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); app.save(); };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
  };
  drag($('rightSplitter'), (dx, _dy, s) => { app.ws.layout.rightWidth = Math.max(270, Math.min(640, s.w - dx)); });
  drag($('cvdSplitter'), (_dx, dy, s) => { app.ws.layout.cvdHeight = Math.max(50, Math.min(360, s.h - dy)); });
}
