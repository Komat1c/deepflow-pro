import type { App } from '../app/App';
import { esc, fmtPrice, fmtUsd, fmtVol, hhmmss, decimalsForStep } from '../core/util';
import { unrealized } from '../trading/broker';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function renderAccount(app: App) {
  const b = app.broker;
  const sym = app.ws.symbol;
  const last = (s: string) => (s === sym ? app.lastPrice : undefined);
  let upnl = 0;
  for (const p of b.positions.values()) {
    const px = last(p.symbol);
    if (px !== undefined) upnl += unrealized(p, px);
    else if (typeof p.exchUpnl === 'number') upnl += p.exchUpnl;
  }
  const mode = app.execMode;
  const liveDown = mode === 'live' && app.liveStatus !== 'authed';
  $('accEq').textContent = liveDown ? '—' : fmtUsd(b.equity(last));
  $('accUpnl').textContent = `${upnl >= 0 ? '+' : ''}${fmtUsd(upnl)}`;
  $('accUpnl').className = `kv-val ${upnl >= 0 ? 'txt-green' : 'txt-red'}`;
  const r = b.realized();
  $('accRpnl').textContent = `${r >= 0 ? '+' : ''}${fmtUsd(r)}`;
  $('accRpnl').className = `kv-val ${r >= 0 ? 'txt-green' : 'txt-red'}`;
  const tick = app.tick;

  const ps = app.positionsHere();
  if (ps.length) {
    $('posSummary').innerHTML = ps.map((pos) => {
      const u = unrealized(pos, app.lastPrice) + pos.realizedPartial;
      const rNow = pos.riskUsd ? `${u >= 0 ? '+' : ''}${(u / pos.riskUsd).toFixed(2)}R` : 'R n/a';
      const extras = [
        pos.tp1 ? (pos.tp1.done ? '<span class="txt-green">TP1 ✓</span>' : `TP1 ${fmtPrice(pos.tp1.price, tick)}`) : '',
        pos.trail ? (pos.trail.active ? '<span class="txt-cyan">trailing</span>' : 'trail armed') : ''
      ].filter(Boolean).join(' · ');
      return `<b class="${pos.side === 'long' ? 'txt-green' : 'txt-red'}">${pos.side.toUpperCase()} ${pos.qty}</b>${pos.qty !== pos.origQty ? `<span class="txt-muted">/${pos.origQty}</span>` : ''} @ ${fmtPrice(pos.entry, tick)} · <b class="${u >= 0 ? 'txt-green' : 'txt-red'}">${rNow}</b><br/>SL ${pos.sl !== null ? fmtPrice(pos.sl, tick) : '<span class="txt-red">NONE</span>'} · TP ${pos.tp !== null ? fmtPrice(pos.tp, tick) : '—'}${extras ? ` · ${extras}` : ''}${mode === 'live' ? ' · <span class="txt-cyan">on Bybit</span>' : ''}`;
    }).join('<hr class="thin"/>');
  } else {
    const n = b.orders.filter((o) => o.symbol === sym).length;
    $('posSummary').textContent = `No ${sym} position · ${n} working limit(s) · ▲/▼ tools or right-click to place`;
  }

  const sz = app.sizer('long');
  $('szQty').textContent = sz.qty.toFixed(decimalsForStep(app.asset().qtyStep));
  $('szRisk').textContent = fmtUsd(sz.riskUsd);
  $('szStop').textContent = fmtPrice(sz.slDist, tick);
  $('szLev').textContent = `${sz.lev.toFixed(1)}x`;
  $('szLev').className = sz.lev > 10 ? 'txt-amber' : 'txt-green';
  const warn = $('szWarn');
  warn.textContent = sz.reason ?? '';
  warn.classList.toggle('hidden', !sz.reason);
  const sl = app.stopDistance('long'), ss = app.stopDistance('short');
  $('szStopSrc').textContent = app.ws.sizer.slMode === 'structure'
    ? `Long stop ${fmtPrice(sl.dist, tick)} (${sl.source}) · Short stop ${fmtPrice(ss.dist, tick)} (${ss.source})`
    : `Stop = ${sl.source}`;

  const g = app.guard();
  const st = g.stats;
  const badge = !app.ws.guard.enabled ? '<span class="txt-dim">OFF</span>'
    : mode === 'replay' ? '<span class="txt-dim">REPLAY (not counted)</span>'
    : g.locked ? '<span class="txt-red">LOCKED</span>'
    : g.overridden ? '<span class="txt-amber">OVERRIDDEN</span>' : '<span class="txt-green">ACTIVE</span>';
  $('guardStatusLine').innerHTML = `<span>Today (${mode}): ${st.trades}/${app.ws.guard.maxTrades} · <b class="${st.netR >= 0 ? 'txt-green' : 'txt-red'}">${st.netR >= 0 ? '+' : ''}${st.netR.toFixed(2)}R</b></span>${badge}`;
  $('guardLockedBox').classList.toggle('hidden', !g.locked);
  $('guardLockReason').textContent = g.reason;
}

export function renderDom(app: App) {
  const box = $('domRows');
  const tick = app.tick;
  const asks = app.book.topAsks(12).reverse();
  const bids = app.book.topBids(12);
  const max = Math.max(1e-9, ...asks.map((a) => a.size), ...bids.map((b) => b.size));
  const orders = app.broker.orders.filter((o) => o.symbol === app.ws.symbol);
  const mark = (p: number) => (orders.some((o) => Math.abs(o.price - p) < tick * 0.5) ? '<span class="txt-amber">● </span>' : '');
  let html = '';
  for (const a of asks) {
    html += `<div class="dom-row" data-px="${a.price}" data-side="short"><div class="dom-cell dom-bid"></div><div class="dom-cell dom-px">${mark(a.price)}${fmtPrice(a.price, tick)}</div><div class="dom-cell dom-ask"><div class="dom-bar dom-bar-ask" style="width:${(a.size / max) * 100}%"></div><span>${fmtVol(a.size)}</span></div></div>`;
  }
  html += `<div class="dom-row mid"><div class="dom-cell dom-bid txt-dim">LAST</div><div class="dom-cell dom-px txt-cyan">${fmtPrice(app.lastPrice, tick)}</div><div class="dom-cell dom-ask txt-dim">${app.isSim ? 'SIM' : app.book.ready ? 'L2' : '…'}</div></div>`;
  for (const b of bids) {
    html += `<div class="dom-row" data-px="${b.price}" data-side="long"><div class="dom-cell dom-bid"><div class="dom-bar dom-bar-bid" style="width:${(b.size / max) * 100}%"></div><span>${fmtVol(b.size)}</span></div><div class="dom-cell dom-px">${mark(b.price)}${fmtPrice(b.price, tick)}</div><div class="dom-cell dom-ask"></div></div>`;
  }
  box.innerHTML = html;
}

export function renderTape(app: App) {
  const wl = $('watchlistBox');
  const items = app.ws.watchlist;
  wl.innerHTML = items.map((w) => {
    const a = app.asset(w.symbol, w.category);
    const act = w.symbol === app.ws.symbol && w.category === app.ws.category;
    const px = act ? app.lastPrice : a.price;
    const chg = a.chg24hPct;
    return `<div class="wl-row ${act ? 'active' : ''}" data-sym="${esc(w.symbol)}" data-cat="${w.category}">
      <span><b class="mono">${esc(w.symbol)}</b> <span class="txt-muted tiny">${w.category === 'linear' ? 'PERP' : w.category.toUpperCase()}</span></span>
      <span class="mono">${px ? fmtPrice(px, a.tick) : '—'} ${chg !== undefined ? `<span class="${chg >= 0 ? 'txt-green' : 'txt-red'} tiny">${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%</span>` : ''}</span>
    </div>`;
  }).join('') || '<div class="empty">Watchlist empty</div>';

  const tick = app.tick;
  const big = Math.max(...app.tape.map((t) => t.size), 0) * 0.5;
  $('tapeList').innerHTML = app.tape.slice(0, 50).map((t) => `<div class="tape-row ${t.size >= big && big > 0 ? 'big' : ''}">
      <span class="txt-muted">${hhmmss(t.ts)}</span>
      <span class="${t.isBuy ? 'txt-green' : 'txt-red'}">${fmtPrice(t.price, tick)}</span>
      <span class="right">${fmtVol(t.size)}</span>
      <span class="right ${t.isBuy ? 'txt-green' : 'txt-red'}">${t.isBuy ? 'BUY' : 'SELL'}</span></div>`).join('')
    || '<div class="empty">Waiting for trades…</div>';
}

let journalFilter: 'all' | 'win' | 'loss' = 'all';
let journalMode: 'paper' | 'live' | 'replay' | 'all' = 'paper';
export function setJournalFilter(f: typeof journalFilter) { journalFilter = f; }
export function setJournalMode(m: typeof journalMode) { journalMode = m; }

export function renderJournal(app: App) {
  const all = app.journal.filter((j) => journalMode === 'all' || j.mode === journalMode);
  const wins = all.filter((j) => j.pnl > 0).length;
  const withR = all.filter((j) => j.rMult !== null);
  const avgR = withR.length ? withR.reduce((s, j) => s + (j.rMult ?? 0), 0) / withR.length : 0;
  $('jCount').textContent = String(all.length);
  $('jWinRate').textContent = all.length ? `${Math.round((wins / all.length) * 100)}%` : '—';
  $('jAvgR').textContent = withR.length ? `${avgR >= 0 ? '+' : ''}${avgR.toFixed(2)}R` : '—';
  $('jAvgR').className = `kv-val ${avgR >= 0 ? 'txt-green' : 'txt-red'}`;

  const by = new Map<string, { n: number; w: number; r: number; rn: number; pnl: number }>();
  for (const j of all) {
    const g = by.get(j.setupTag) ?? { n: 0, w: 0, r: 0, rn: 0, pnl: 0 };
    g.n++; if (j.pnl > 0) g.w++; if (j.rMult !== null) { g.r += j.rMult; g.rn++; } g.pnl += j.pnl;
    by.set(j.setupTag, g);
  }
  $('journalSetupStats').innerHTML = by.size
    ? `<table class="setup-tbl"><thead><tr><th>Setup</th><th>#</th><th>WR</th><th>Avg R</th><th>Net</th></tr></thead><tbody>${[...by].sort((a, b) => b[1].pnl - a[1].pnl).map(([k, v]) =>
      `<tr><td class="txt-cyan">${esc(k)}</td><td>${v.n}</td><td>${Math.round((v.w / v.n) * 100)}%</td><td>${v.rn ? (v.r / v.rn).toFixed(2) : '—'}</td><td class="${v.pnl >= 0 ? 'txt-green' : 'txt-red'}">${fmtUsd(v.pnl)}</td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">Setup stats appear after your first closed trade.</div>';

  const cv = $('journalEqCanvas') as HTMLCanvasElement;
  const W = cv.clientWidth || 300, H = cv.clientHeight || 70;
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d')!;
  ctx.fillStyle = '#0c0c10'; ctx.fillRect(0, 0, W, H);
  const pts = [0];
  for (const j of all.slice().reverse()) pts.push(pts[pts.length - 1] + j.pnl);
  if (pts.length > 1) {
    const hi = Math.max(...pts), lo = Math.min(...pts);
    ctx.strokeStyle = pts[pts.length - 1] >= 0 ? '#10b981' : '#ef4444'; ctx.lineWidth = 1.6;
    ctx.beginPath();
    pts.forEach((v, i) => {
      const x = 6 + (i / (pts.length - 1)) * (W - 12);
      const y = 16 + ((hi - v) / Math.max(1e-9, hi - lo)) * (H - 22);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.stroke();
  }

  const list = all.filter((j) => journalFilter === 'all' || (journalFilter === 'win' ? j.pnl > 0 : j.pnl <= 0));
  $('journalList').innerHTML = list.slice(0, 300).map((j) => {
    const t = app.asset(j.symbol).tick;
    return `<div class="j-card">
      <div class="row-between mono small">
        <span><b>${esc(j.symbol)}</b> <span class="${j.side === 'long' ? 'txt-green' : 'txt-red'}">${j.side.toUpperCase()}</span> · <span class="txt-cyan">${esc(j.setupTag)}</span>${j.mode !== 'paper' ? ` <span class="badge ${j.mode === 'live' ? 'badge-red' : 'badge-amber'}">${j.mode.toUpperCase()}</span>` : ''}</span>
        <b class="${j.pnl >= 0 ? 'txt-green' : 'txt-red'}">${fmtUsd(j.pnl)}${j.rMult !== null ? ` (${j.rMult >= 0 ? '+' : ''}${j.rMult.toFixed(2)}R)` : ''}</b>
      </div>
      <div class="mono txt-muted tiny">${fmtPrice(j.entry, t)} → ${fmtPrice(j.exit, t)} · ${esc(j.reason)} · ${new Date(j.exitTs).toLocaleString()}</div>
      <input class="j-note" data-jid="${j.id}" value="${esc(j.note)}" placeholder="Add a note…" />
    </div>`;
  }).join('') || '<div class="empty">No trades logged yet.</div>';
}

export function renderLog(app: App) {
  const tick = app.tick;
  $('alertsList').innerHTML = app.ws.alerts.map((a) => `<div class="dd-row mono small">
      <span>${a.triggered ? '✅' : '🔔'} ${esc(a.symbol)} ${a.above ? '≥' : '≤'} ${fmtPrice(a.price, a.symbol === app.ws.symbol ? tick : app.asset(a.symbol).tick)}</span>
      <button class="btn btn-xs" data-delalert="${a.id}">✕</button></div>`).join('')
    || '<div class="empty">Right-click the chart or use the 🔔 tool to add alerts.</div>';
  const cls: Record<string, string> = { ok: 'txt-green', err: 'txt-red', amber: 'txt-amber', cyan: 'txt-cyan', dim: 'txt-dim' };
  $('logList').innerHTML = app.logs.slice(0, 150).map((l) => `<div class="${cls[l.tone]}"><span class="txt-muted">[${hhmmss(l.ts)}]</span> ${esc(l.msg)}</div>`).join('');
}

export function renderStatus(app: App) {
  const ws = app.ws;
  $('symLbl').textContent = ws.symbol;
  $('catLbl').textContent = ws.category === 'linear' ? 'PERP' : ws.category.toUpperCase();
  const dot = $('connDot');
  const feed = app.feedStatus;
  dot.className = `dot ${feed === 'live' ? 'live' : feed === 'error' || feed === 'closed' ? 'err' : ''}`;
  $('connLbl').textContent = app.isSim ? 'SIM' : `${ws.feedEnv === 'demo' ? 'DEMO' : 'MAINNET'} ${feed === 'live' ? '' : '· ' + feed.toUpperCase()}`.trim();

  const em = $('execModeBadge');
  const mode = app.execMode;
  if (mode === 'replay') { em.textContent = 'REPLAY ACCOUNT'; em.className = 'badge badge-amber'; }
  else if (mode === 'live') {
    const ok = app.liveStatus === 'authed';
    em.textContent = `LIVE · ${ws.feedEnv.toUpperCase()} · ${ok ? 'CONNECTED' : app.liveStatus.toUpperCase()}`;
    em.className = `badge ${ok ? 'badge-red' : 'badge-amber'}`;
  } else { em.textContent = 'PAPER (simulated)'; em.className = 'badge badge-green'; }

  const arm = $('armLiveBtn');
  arm.classList.toggle('hidden', mode !== 'live');
  arm.classList.toggle('btn-armed', app.liveArmed);
  arm.textContent = app.liveArmed ? `🔓 ARMED ${Math.ceil((app.liveArmedUntil - Date.now()) / 60_000)}m` : '🔒 Arm live';
  const hk = $('hotkeyToggleBtn');
  hk.classList.toggle('active', ws.hotkeysOn);
  hk.textContent = ws.hotkeysOn ? (mode === 'live' && !app.liveArmed ? '⌨ Keys (arm req.)' : '⌨ Keys ON') : '⌨ Keys OFF';

  const r = app.replay;
  $('replayToggleBtn').classList.toggle('active', r.active);
  $('replayControls').classList.toggle('hidden', !r.active);
  $('replayPlayBtn').textContent = r.playing ? '⏸' : '▶';
  $('replayProgLbl').textContent = `${r.idx}/${r.full.length}`;

  $('autoScaleBtn').classList.toggle('active', app.vp.autoY);
  document.querySelectorAll<HTMLElement>('.layout-btn').forEach((b) => b.classList.toggle('active', b.dataset.layout === ws.layout.mode));
  $('themeBtn').textContent = ws.theme === 'deepcharts' ? 'DeepCharts' : 'Classic';
  $('drawSyncBadge').textContent = `DRAW: ${app.drawings.length}`;
  $('cvdPane').classList.toggle('hidden', !ws.ind.showCVD);
  $('cvdSplitter').classList.toggle('hidden', !ws.ind.showCVD);

  $('cacheKeyLbl').textContent = `${ws.symbol} ${ws.barParam}`;
  $('cacheBarsLbl').textContent = String(app.bars.length);
  $('cacheSavedLbl').textContent = app.lastCacheSave ? hhmmss(app.lastCacheSave) : 'Never';
}
