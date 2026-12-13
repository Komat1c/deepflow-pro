/** Phone layout: bottom tab bar, "More" page and floating chart buttons. */
import type { App } from '../app/App';
import { setTool } from '../chart/interaction';
import { HIT_THRESHOLD } from '../engine/scanner-core';
import { openMenuAt, switchTab } from './bind';
import { filteredResults } from './scanner';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const $$ = <T extends HTMLElement = HTMLElement>(sel: string) => Array.from(document.querySelectorAll<T>(sel));
const root = document.documentElement;

export function showMobilePage(app: App, tab: string) {
  $$('.m-nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.mtab === tab));
  if (tab === 'chart') {
    root.classList.remove('m-page');
    app.chartDirty = true;
    return;
  }
  root.classList.add('m-page');
  switchTab(app, tab);
}

function syncToolButtons(app: App) {
  $$('[data-mtool]').forEach((b) => b.classList.toggle('active', b.dataset.mtool === app.activeTool));
}

export function bindMobile(app: App) {
  $$('.m-nav-btn').forEach((b) => b.addEventListener('click', () => showMobilePage(app, b.dataset.mtab!)));

  $$('[data-mtool]').forEach((b) => b.addEventListener('click', () => {
    const tool = b.dataset.mtool as App['activeTool'];
    setTool(app, app.activeTool === tool && tool !== 'cursor' ? 'cursor' : tool);
    syncToolButtons(app);
    if (tool !== 'cursor') { showMobilePage(app, 'chart'); app.ui.toast(tool === 'long' || tool === 'short' ? 'Tap the entry, drag to your stop' : 'Draw on the chart'); }
  }));
  // tool buttons also reset after a drawing/ticket completes
  window.addEventListener('pointerup', () => setTimeout(() => syncToolButtons(app), 0));

  $('mFitBtn').addEventListener('click', () => { app.vp.autoY = true; app.vp.fitY(app.bars, app.tick); app.chartDirty = true; });
  $('mDelDrawBtn').addEventListener('click', () => {
    if (app.selectedDrawingId) { app.deleteDrawing(app.selectedDrawingId); app.ui.toast('Drawing deleted'); }
    else app.ui.toast('Tap a drawing on the chart first');
  });

  const centerMenu = (id: string) => {
    const m = $(id);
    $$('.dd-menu').forEach((x) => x.classList.remove('open'));
    openMenuAt(m, 8, 56);
  };
  $$('.more-btn').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    switch (b.dataset.more) {
      case 'bot': switchTab(app, 'bot'); break;
      case 'tape': switchTab(app, 'tape'); break;
      case 'alerts': switchTab(app, 'alerts'); break;
      case 'conn': $('connBtn').click(); break;
      case 'settings': $('settingsBtn').click(); break;
      case 'ind': centerMenu('indMenu'); break;
      case 'smc': centerMenu('smcMenu'); break;
      case 'replay':
        if (app.replay.active) app.exitReplay(); else app.startReplay();
        showMobilePage(app, 'chart');
        break;
      case 'style': {
        const order = ['footprint', 'candles', 'hollow'] as const;
        app.ws.chartStyle = order[(order.indexOf(app.ws.chartStyle) + 1) % order.length];
        (document.getElementById('chartStyleSelect') as HTMLSelectElement).value = app.ws.chartStyle;
        app.save(); app.chartDirty = true;
        app.ui.toast(`Chart style: ${app.ws.chartStyle}`);
        break;
      }
    }
  }));

  // scanner badge on the tab bar
  const orig = app.ui.renderScanner;
  app.ui.renderScanner = () => {
    orig();
    const n = filteredResults(app).filter((r) => r.score >= HIT_THRESHOLD).length;
    const badge = $('mScanBadge');
    badge.textContent = String(n);
    badge.classList.toggle('hidden', n === 0);
  };

  // Android back button: leave a page → chart
  window.addEventListener('popstate', () => showMobilePage(app, 'chart'));
  // phones start in single-chart layout
  if (root.classList.contains('mobile') && app.ws.layout.mode !== '1') { app.ws.layout.mode = '1'; app.rebuildMinis(); }
}
