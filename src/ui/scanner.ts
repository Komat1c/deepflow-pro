import type { App } from '../app/App';
import { esc, fmtPrice, hhmmss } from '../core/util';
import { HIT_THRESHOLD, matchesPreset, ScanResult } from '../engine/scanner-core';

const GRADE_COL: Record<string, string> = { 'A+': '#22c55e', A: '#10b981', B: '#22d3ee', C: '#f59e0b', '': '#475569' };

const $ = (id: string) => document.getElementById(id)!;

export function filteredResults(app: App): ScanResult[] {
  const s = app.ws.scanner;
  return app.scan.results.filter((r) => {
    if (r.score < s.minScore) return false;
    if (s.dir !== 'all' && r.dir !== s.dir) return false;
    if (s.filter !== 'all' && !r.flags[s.filter]) return false;
    if (s.htfOnly && s.htf !== 'off' && r.htf?.aligned !== true) return false;
    return matchesPreset(r, s.preset);
  });
}

export function renderScanner(app: App) {
  const sc = app.scan;
  $('scanProgBar').style.width = `${sc.running ? sc.progress : sc.results.length ? 100 : 0}%`;
  const rows = filteredResults(app);
  $('scanHitCount').textContent = String(rows.filter((r) => r.score >= HIT_THRESHOLD).length);
  $('scanStatusLbl').innerHTML = sc.running
    ? `<span>Scanning ${app.ws.scanner.tf}… ${sc.progress}%</span><span>closed bars only</span>`
    : `<span>${esc(sc.source || '—')} · ${rows.length}/${sc.results.length} shown${sc.failed.length ? ` · <span class="txt-amber">${sc.failed.length} failed</span>` : ''}</span><span>${sc.lastRun ? hhmmss(sc.lastRun) : ''}</span>`;

  const box = $('scannerList');
  if (!rows.length) {
    box.innerHTML = `<div class="empty">${sc.running ? 'Scanning…' : 'No setups match these filters.<br/>Try preset “All setups” or lower Min score.'}</div>`;
    return;
  }
  box.innerHTML = rows.map((r) => {
    const tick = app.asset(r.symbol, 'linear').tick;
    const col = GRADE_COL[r.grade ?? ''] ?? '#475569';
    const dots = [0, 1, 2, 3].map((i) => `<span class="conf-dot ${i < (r.confluence ?? 0) ? 'on' : ''}"></span>`).join('');
    const dirBadge = r.dir ? `<span class="badge ${r.dir === 'bull' ? 'badge-green' : 'badge-red'}">${r.dir === 'bull' ? 'BULL' : 'BEAR'}</span>` : '<span class="badge badge-amber">MIXED</span>';
    const tags = r.signals.length
      ? r.signals.map((t) => `<span class="badge ${t.dir === 'bull' ? 'badge-green' : t.dir === 'bear' ? 'badge-red' : 'badge-cyan'}" title="+${t.pts} pts">${esc(t.label)}</span>`).join('')
      : '<span class="txt-muted tiny">no confluence</span>';
    const active = r.symbol === app.ws.symbol && app.ws.category === 'linear';
    return `<div class="scan-card ${active ? 'active' : ''}" data-sym="${esc(r.symbol)}" data-tf="${r.tf}">
      <div class="row-between">
        <div class="row-gap"><b class="mono" style="color:#fff">${esc(r.symbol)}</b>${dirBadge}${r.source === 'sim' ? '<span class="badge badge-violet">SIM</span>' : ''}<span class="mono txt-dim tiny">${fmtPrice(r.price, tick)}</span></div>
        <div class="score-pill" title="Score ${r.score}/100 · ${r.confluence ?? 0}/4 evidence groups agree (liquidity, structure, zone, flow)">
          <span class="conf-dots">${dots}</span>
          <div class="score-track"><div class="score-fill" style="width:${r.score}%;background:${col}"></div></div>
          <span style="color:${col}">${r.score}</span>${r.grade ? `<span class="grade" style="border-color:${col};color:${col}">${r.grade}</span>` : ''}
        </div>
      </div>
      <div class="scan-tags">${tags}</div>
      <div class="mono txt-muted tiny row-between">
        <span>Δ ${r.deltaBias ? (r.deltaBias === 'bull' ? '+' : '−') : 'n/a'} · RVOL ${r.rvol.toFixed(1)}x${r.funding !== null ? ` · F ${(r.funding * 100).toFixed(3)}%` : ''}${r.oiChgPct !== null ? ` · OI ${r.oiChgPct >= 0 ? '+' : ''}${r.oiChgPct.toFixed(1)}%` : ''}</span>
        <span>${r.htf ? `${r.htf.tf} ${r.htf.bias === 'bull' ? '▲' : r.htf.bias === 'bear' ? '▼' : '–'} · ` : ''}${r.chgPct >= 0 ? '+' : ''}${r.chgPct.toFixed(2)}% · ${r.session}</span>
      </div>
    </div>`;
  }).join('');
}
