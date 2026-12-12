import type { App, UiHooks } from '../app/App';
import { bridge, isDesktop } from '../core/bridge';
import type { Category } from '../core/types';
import { esc, fmtPrice } from '../core/util';
import { BAR_PARAMS } from '../data/bars';
import { clearCharts } from '../data/historyCache';
import { setBrowserProxy } from '../data/bybitPublic';
import { journalToCsv, saveJournal } from '../trading/journal';
import { setTool, MenuItem, newTicket } from '../chart/interaction';
import { DEFAULT_WORKSPACE, HOTKEY_LABELS, HotkeyAction, SETUP_TAGS } from '../app/workspace';
import { footprintStats } from '../data/historyCache';
import { applyPanelSizes, bindSplitters, bindTicket, renderBacktest, renderLayout, renderTicket } from './extras';
import { renderAccount, renderDom, renderJournal, renderLog, renderStatus, renderTape, setJournalFilter, setJournalMode } from './panels';
import { renderScanner } from './scanner';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const $$ = <T extends HTMLElement = HTMLElement>(sel: string) => Array.from(document.querySelectorAll<T>(sel));

export function createUi(app: App): UiHooks {
  let toastTimer = 0;
  const ui: UiHooks = {
    renderAll() {
      renderStatus(app); renderAccount(app); renderDom(app); renderTape(app);
      renderScanner(app); renderJournal(app); renderLog(app);
      populateBarParams(app);
      app.chartDirty = true;
    },
    renderAccount: () => renderAccount(app),
    renderDom: () => renderDom(app),
    renderTape: () => renderTape(app),
    renderScanner: () => renderScanner(app),
    renderJournal: () => renderJournal(app),
    renderLog: () => renderLog(app),
    renderStatus: () => renderStatus(app),
    renderBacktest: () => renderBacktest(app),
    renderTicket: () => renderTicket(app),
    renderLayout: () => renderLayout(app),
    toast(msg: string) {
      const el = $('toast');
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => el.classList.remove('show'), 2800);
    },
    confirm(title: string, body: string, okLabel = 'OK') {
      return new Promise<boolean>((resolve) => {
        $('confirmTitle').textContent = title;
        $('confirmBody').innerHTML = body;
        $('confirmOkBtn').textContent = okLabel;
        const m = $('confirmModal');
        m.classList.add('open');
        const done = (v: boolean) => {
          m.classList.remove('open');
          $('confirmOkBtn').onclick = null; $('confirmCancelBtn').onclick = null;
          window.removeEventListener('keydown', onKey, true);
          resolve(v);
        };
        const onKey = (e: KeyboardEvent) => {
          if (e.key === 'Escape') { e.stopPropagation(); done(false); }
          if (e.key === 'Enter') { e.stopPropagation(); done(true); }
        };
        window.addEventListener('keydown', onKey, true);
        $('confirmOkBtn').onclick = () => done(true);
        $('confirmCancelBtn').onclick = () => done(false);
        $('confirmOkBtn').focus();
      });
    }
  };
  return ui;
}

function populateBarParams(app: App) {
  const sel = $<HTMLSelectElement>('barParamSelect');
  const list = BAR_PARAMS[app.ws.barType];
  if (sel.dataset.type !== app.ws.barType) {
    sel.innerHTML = list.map((v) => `<option value="${v}">${v}</option>`).join('');
    sel.dataset.type = app.ws.barType;
  }
  sel.value = app.ws.barParam;
  $<HTMLSelectElement>('barTypeSelect').value = app.ws.barType;
  $<HTMLSelectElement>('chartStyleSelect').value = app.ws.chartStyle;
}

export function openMenuAt(menu: HTMLElement, x: number, y: number) {
  menu.dataset.openedAt = String(Date.now());
  menu.classList.add('open');
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(window.innerWidth - r.width - 6, x)}px`;
  menu.style.top = `${Math.min(window.innerHeight - r.height - 6, y)}px`;
}

export function chartMenu(app: App) {
  const menu = $('chartCtxMenu');
  return {
    open(x: number, y: number, items: MenuItem[]) {
      menu.innerHTML = items.map((it, i) => `<div class="dd-row ${it.cls ?? ''}" data-i="${i}">${esc(it.label)}</div>`).join('');
      const openedAt = Date.now();
      menu.dataset.openedAt = String(openedAt);
      menu.querySelectorAll<HTMLElement>('[data-i]').forEach((el) => {
        el.onclick = () => {
          // ignore the synthetic click that follows a long-press, so lifting the finger can't place an order
          if (Date.now() - openedAt < 400) return;
          menu.classList.remove('open'); items[Number(el.dataset.i)].action(); app.chartDirty = true;
        };
      });
      openMenuAt(menu, x + 8, y + 8);
    },
    close() { menu.classList.remove('open'); }
  };
}

export function bindUi(app: App) {
  const ws = app.ws;
  const save = () => app.save();

  // ---- dropdown menus
  const dd = (btn: string, menu: string, before?: () => void) => {
    $(btn).addEventListener('click', (e) => {
      e.stopPropagation();
      const m = $(menu);
      const was = m.classList.contains('open');
      $$('.dd-menu').forEach((x) => x.classList.remove('open'));
      if (!was) { before?.(); const r = $(btn).getBoundingClientRect(); openMenuAt(m, r.left, r.bottom + 4); }
    });
  };
  dd('indMenuBtn', 'indMenu');
  dd('smcMenuBtn', 'smcMenu');
  dd('cacheMenuBtn', 'cacheMenu', () => renderStatus(app));
  document.addEventListener('pointerdown', (e) => {
    const t = e.target as HTMLElement;
    if (t.closest('.dd-menu') || t.closest('#indMenuBtn,#smcMenuBtn,#cacheMenuBtn,.more-btn')) return;
    $$('.dd-menu').forEach((m) => { if (Date.now() - Number(m.dataset.openedAt || 0) > 400) m.classList.remove('open'); });
  });

  $$<HTMLInputElement>('.ind-chk').forEach((chk) => {
    const k = chk.dataset.ind as keyof typeof ws.ind;
    chk.checked = Boolean(ws.ind[k]);
    chk.addEventListener('change', () => {
      (ws.ind as any)[k] = chk.checked;
      save(); app.invalidateSmc(); renderStatus(app);
    });
  });
  const bindSel = (id: string, get: () => string, set: (v: string) => void) => {
    const el = $<HTMLSelectElement>(id);
    el.value = get();
    el.addEventListener('change', () => { set(el.value); save(); app.invalidateSmc(); });
  };
  bindSel('fvgExtendSelect', () => ws.ind.fvgExtend, (v) => (ws.ind.fvgExtend = v as any));
  bindSel('smcSwingLenSelect', () => String(ws.ind.smcSwingLen), (v) => (ws.ind.smcSwingLen = Number(v)));
  bindSel('smcObMitSelect', () => ws.ind.smcObMit, (v) => (ws.ind.smcObMit = v as any));

  // ---- cache
  const autoSave = $<HTMLInputElement>('autoSaveHistChk');
  autoSave.checked = ws.autoSaveHistory;
  autoSave.addEventListener('change', () => { ws.autoSaveHistory = autoSave.checked; save(); });
  $('saveCacheNowBtn').addEventListener('click', async () => { await app.saveHistory(true); renderStatus(app); app.ui.toast(`Saved ${app.bars.length} bars`); });
  $('reloadChartBtn').addEventListener('click', async () => { await app.loadChart(); app.ui.renderAll(); });
  $('clearCacheBtn').addEventListener('click', async () => { await clearCharts(); app.ui.toast('Cleared cached history'); });

  // ---- topbar
  populateBarParams(app);
  $<HTMLSelectElement>('barTypeSelect').addEventListener('change', (e) => app.setBarType((e.target as HTMLSelectElement).value as any));
  $<HTMLSelectElement>('barParamSelect').addEventListener('change', (e) => app.setBarType(ws.barType, (e.target as HTMLSelectElement).value));
  $<HTMLSelectElement>('chartStyleSelect').addEventListener('change', (e) => { ws.chartStyle = (e.target as HTMLSelectElement).value as any; save(); app.chartDirty = true; });
  $('autoScaleBtn').addEventListener('click', () => { app.vp.autoY = !app.vp.autoY; if (app.vp.autoY) app.vp.fitY(app.bars, app.tick); app.chartDirty = true; renderStatus(app); });
  $('themeBtn').addEventListener('click', () => { ws.theme = ws.theme === 'deepcharts' ? 'classic' : 'deepcharts'; save(); renderStatus(app); app.chartDirty = true; });
  $('scannerQuickBtn').addEventListener('click', () => switchTab(app, 'scanner'));
  $('replayToggleBtn').addEventListener('click', () => (app.replay.active ? app.exitReplay() : app.startReplay()));
  $('replayStepBtn').addEventListener('click', () => app.stepReplay());
  $('replayPlayBtn').addEventListener('click', () => { app.replay.playing = !app.replay.playing; renderStatus(app); });
  $('replayExitBtn').addEventListener('click', () => app.exitReplay());

  // ---- drawing tools
  $$('.tool-btn[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(app, b.dataset.tool as any)));
  $('delSelectedDrawBtn').addEventListener('click', () => {
    if (app.selectedDrawingId) { app.deleteDrawing(app.selectedDrawingId); renderStatus(app); } else app.ui.toast('Click a drawing to select it first');
  });
  $('clearDrawsBtn').addEventListener('click', async () => {
    if (!app.drawings.length) return;
    if (!(await app.ui.confirm('Clear drawings?', `Remove all ${app.drawings.length} drawings on ${esc(ws.symbol)}?`, 'Clear'))) return;
    ws.drawingsBySymbol[ws.symbol] = [];
    app.selectedDrawingId = null;
    save(); renderStatus(app); app.chartDirty = true;
  });

  // ---- tabs
  $$('.rp-tab').forEach((t) => t.addEventListener('click', () => switchTab(app, t.dataset.tab!)));

  // ---- sizer & guard
  $<HTMLSelectElement>('setupTagSelect').innerHTML = SETUP_TAGS.map((t) => `<option>${esc(t)}</option>`).join('');
  const num = (id: string, get: () => number, set: (v: number) => void) => {
    const el = $<HTMLInputElement>(id);
    el.value = String(get());
    el.addEventListener('input', () => { const v = Number(el.value); if (Number.isFinite(v) && v > 0) { set(v); save(); app.uiDirty = true; } });
  };
  num('riskValInput', () => ws.sizer.riskPct, (v) => (ws.sizer.riskPct = v));
  num('slValueInput', () => ws.sizer.slValue, (v) => (ws.sizer.slValue = v));
  num('rrInput', () => ws.sizer.rr, (v) => (ws.sizer.rr = v));
  num('maxLevInput', () => ws.sizer.maxLev, (v) => (ws.sizer.maxLev = v));
  const slMode = $<HTMLSelectElement>('slModeSelect');
  slMode.value = ws.sizer.slMode;
  slMode.addEventListener('change', () => {
    ws.sizer.slMode = slMode.value as any;
    ws.sizer.slValue = ws.sizer.slMode === 'atr' ? 1.5 : ws.sizer.slMode === 'pct' ? 0.5 : ws.sizer.slMode === 'structure' ? 0 : 40;
    $<HTMLInputElement>('slValueInput').disabled = ws.sizer.slMode === 'structure';
    $<HTMLInputElement>('slValueInput').value = String(ws.sizer.slValue);
    save(); app.uiDirty = true;
  });
  num('qtyInput', () => ws.sizer.manualQtyValue, (v) => (ws.sizer.manualQtyValue = v));
  num('guardMaxLossInput', () => ws.guard.maxLossR, (v) => (ws.guard.maxLossR = v));
  num('guardMaxTrInput', () => ws.guard.maxTrades, (v) => (ws.guard.maxTrades = Math.round(v)));
  const tag = $<HTMLSelectElement>('setupTagSelect');
  tag.value = ws.sizer.setupTag;
  tag.addEventListener('change', () => { ws.sizer.setupTag = tag.value; save(); });
  const mq = $<HTMLInputElement>('manualQtyChk');
  mq.checked = ws.sizer.manualQty;
  $('manualQtyRow').classList.toggle('hidden', !mq.checked);
  mq.addEventListener('change', () => { ws.sizer.manualQty = mq.checked; $('manualQtyRow').classList.toggle('hidden', !mq.checked); save(); app.uiDirty = true; });
  const ge = $<HTMLInputElement>('guardEnableChk');
  ge.checked = ws.guard.enabled;
  ge.addEventListener('change', () => { ws.guard.enabled = ge.checked; save(); app.uiDirty = true; });
  const mg = ws.manage;
  const chk = (id: string, get: () => boolean, set: (v: boolean) => void) => {
    const el = $<HTMLInputElement>(id);
    el.checked = get();
    el.addEventListener('change', () => { set(el.checked); save(); app.uiDirty = true; if (app.ticket) renderTicket(app); });
  };
  chk('tp1OnChk', () => mg.tp1On, (v) => (mg.tp1On = v));
  chk('beAfterChk', () => mg.beAfterTp1, (v) => (mg.beAfterTp1 = v));
  chk('trailOnChk', () => mg.trailOn, (v) => (mg.trailOn = v));
  num('tp1RInput', () => mg.tp1R, (v) => (mg.tp1R = v));
  num('tp1PctInput', () => mg.tp1Pct, (v) => (mg.tp1Pct = Math.min(95, Math.max(5, v))));
  num('trailRInput', () => mg.trailR, (v) => (mg.trailR = v));
  const ta = $<HTMLInputElement>('trailActInput');
  ta.value = String(mg.trailActR);
  ta.addEventListener('input', () => { const v = Number(ta.value); if (Number.isFinite(v) && v >= 0) { mg.trailActR = v; save(); } });
  $('guardUnlockBtn').addEventListener('click', async () => {
    if (await app.ui.confirm('Override daily guardrail?', 'Your loss/trade limit for today has been reached. Overriding lasts until midnight.', 'Override')) app.overrideGuard();
  });

  // ---- execution buttons
  $('buyMktBtn').addEventListener('click', () => app.marketOrder('long'));
  $('sellMktBtn').addEventListener('click', () => app.marketOrder('short'));
  $('beBtn').addEventListener('click', () => app.breakEven());
  $('flattenBtn').addEventListener('click', () => app.flatten());
  $('armLiveBtn').addEventListener('click', () => app.armLive());
  $('hotkeyToggleBtn').addEventListener('click', () => { ws.hotkeysOn = !ws.hotkeysOn; save(); renderStatus(app); });

  $('domRows').addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.dom-row[data-px]');
    if (row) app.limitOrder(row.dataset.side as 'long' | 'short', Number(row.dataset.px));
  });
  $('watchlistBox').addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.wl-row[data-sym]');
    if (row) app.selectAsset(row.dataset.sym!, row.dataset.cat as Category);
  });

  // ---- scanner
  const sc = ws.scanner;
  const sel = (id: string, get: () => string, set: (v: string) => void, rescan = false) => {
    const el = $<HTMLSelectElement>(id);
    el.value = get();
    el.addEventListener('change', () => { set(el.value); save(); if (rescan) app.runScan(); else renderScanner(app); });
  };
  sel('scanPresetSelect', () => sc.preset, (v) => (sc.preset = v as any));
  sel('scanTfSelect', () => sc.tf, (v) => (sc.tf = v), true);
  sel('scanUniverseSelect', () => sc.universe, (v) => (sc.universe = v as any), true);
  sel('scanDirSelect', () => sc.dir, (v) => (sc.dir = v as any));
  sel('scanHtfSelect', () => sc.htf, (v) => (sc.htf = v as any), true);
  const htfOnly = $<HTMLInputElement>('scanHtfOnlyChk');
  htfOnly.checked = sc.htfOnly;
  htfOnly.addEventListener('change', () => { sc.htfOnly = htfOnly.checked; save(); renderScanner(app); });
  $('backtestBtn').addEventListener('click', () => { renderBacktest(app); $('backtestModal').classList.add('open'); });
  $('runBacktestBtn').addEventListener('click', () => app.runBacktest());
  const chime = $<HTMLInputElement>('scanChimeChk');
  chime.checked = sc.chime;
  chime.addEventListener('change', () => { sc.chime = chime.checked; save(); });
  const auto = $<HTMLInputElement>('scanAutoChk');
  auto.checked = sc.auto;
  auto.addEventListener('change', () => { sc.auto = auto.checked; save(); app.scheduleAutoScan(); });
  const minS = $<HTMLInputElement>('scanMinScore');
  minS.value = String(sc.minScore);
  minS.addEventListener('input', () => { sc.minScore = Math.max(0, Math.min(100, Number(minS.value) || 0)); save(); renderScanner(app); });
  $$('.scan-flt').forEach((b) => {
    b.classList.toggle('active', b.dataset.sflt === sc.filter);
    b.addEventListener('click', () => {
      sc.filter = b.dataset.sflt as any;
      $$('.scan-flt').forEach((x) => x.classList.toggle('active', x === b));
      save(); renderScanner(app);
    });
  });
  $('runScanBtn').addEventListener('click', () => app.runScan());
  $('scannerList').addEventListener('click', (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('.scan-card');
    if (card) app.selectAsset(card.dataset.sym!, app.isSim ? 'linear' : 'linear', card.dataset.tf);
  });

  // ---- journal
  const jm = $<HTMLSelectElement>('jModeSelect');
  jm.value = 'paper';
  jm.addEventListener('change', () => { setJournalMode(jm.value as any); renderJournal(app); });
  $$('.j-flt').forEach((b) => b.addEventListener('click', () => {
    setJournalFilter(b.dataset.flt as any);
    $$('.j-flt').forEach((x) => x.classList.toggle('active', x === b));
    renderJournal(app);
  }));
  $('journalList').addEventListener('change', (e) => {
    const inp = e.target as HTMLInputElement;
    if (!inp.classList.contains('j-note')) return;
    const t = app.journal.find((j) => String(j.id) === inp.dataset.jid);
    if (t) { t.note = inp.value; saveJournal(app.journal); }
  });
  $('exportCsvBtn').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([journalToCsv(app.journal)], { type: 'text/csv' }));
    a.download = `deepflow_journal_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('clearJournalBtn').addEventListener('click', async () => {
    if (!(await app.ui.confirm('Clear journal?', `Delete all ${app.journal.length} journal entries? This also resets today's guardrail count.`, 'Delete all'))) return;
    app.journal = []; saveJournal(app.journal); renderJournal(app); app.uiDirty = true;
  });

  // ---- alerts
  $('alertsList').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-delalert]');
    if (!b) return;
    ws.alerts = ws.alerts.filter((a) => a.id !== b.dataset.delalert);
    save(); renderLog(app); app.chartDirty = true;
  });
  $('clearAlertsBtn').addEventListener('click', () => { ws.alerts = []; save(); renderLog(app); app.chartDirty = true; });

  // ---- modals
  $$('[data-close]').forEach((b) => b.addEventListener('click', () => $(b.dataset.close!).classList.remove('open')));
  bindAssetPicker(app);
  bindConnection(app);
  bindSettings(app);
  bindTicket(app);
  bindSplitters(app);
  applyPanelSizes(app);
  $<HTMLInputElement>('slValueInput').disabled = ws.sizer.slMode === 'structure';
  $$('.layout-btn').forEach((b) => b.addEventListener('click', () => {
    ws.layout.mode = b.dataset.layout as any;
    save(); app.rebuildMinis(); renderStatus(app);
  }));
  $('chartGrid').addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const symBtn = t.closest<HTMLElement>('[data-mini-sym]');
    if (symBtn) { openAssetPicker(app, Number(symBtn.dataset.miniSym)); return; }
    const mainBtn = t.closest<HTMLElement>('[data-mini-main]');
    if (mainBtn) app.promoteMini(Number(mainBtn.dataset.miniMain));
  });
  $('chartGrid').addEventListener('change', (e) => {
    const t = e.target as HTMLSelectElement;
    if (t.dataset.miniTf !== undefined) app.setMini(Number(t.dataset.miniTf), { tf: t.value });
  });

  // ---- keyboard
  window.addEventListener('keydown', (e) => {
    const tagName = (document.activeElement?.tagName ?? '').toUpperCase();
    const inField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openAssetPicker(app, null); return; }
    if (e.key === 'Escape') {
      if (hotkeyListening) return;
      setTool(app, 'cursor'); app.draft = null; app.selectedDrawingId = null;
      if (app.ticket) { app.ticket = null; renderTicket(app); }
      $$('.modal-bg').forEach((m) => { if (m.id !== 'confirmModal') m.classList.remove('open'); });
      $$('.dd-menu').forEach((m) => m.classList.remove('open'));
      app.chartDirty = true;
      return;
    }
    if (inField || e.ctrlKey || e.metaKey || e.altKey) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && app.selectedDrawingId) {
      e.preventDefault(); app.deleteDrawing(app.selectedDrawingId); renderStatus(app); return;
    }
    if (e.repeat) return;
    const k = e.key.toLowerCase();
    const action = (Object.keys(ws.hotkeys) as HotkeyAction[]).find((a) => ws.hotkeys[a] === k);
    if (!action) return;
    if (action === 'longTool') { setTool(app, 'long'); return; }
    if (action === 'shortTool') { setTool(app, 'short'); return; }
    if (action === 'runScan') { app.runScan(); return; }
    if (action === 'replayStep') { if (app.replay.active) app.stepReplay(); return; }
    if (action === 'replayPlay') { if (app.replay.active) { app.replay.playing = !app.replay.playing; renderStatus(app); } return; }
    if (!ws.hotkeysOn) return;
    if (app.execMode === 'live' && !app.liveArmed) { app.ui.toast('Trading hotkeys need 🔒 Arm live in live mode'); return; }
    if (action === 'buy') app.marketOrder('long');
    else if (action === 'sell') app.marketOrder('short');
    else if (action === 'breakeven') app.breakEven();
    else if (action === 'flatten') app.flatten();
  });

  window.addEventListener('resize', () => { app.chartDirty = true; });
  window.addEventListener('beforeunload', () => { app.save(); app.saveHistory(); });
  window.setInterval(() => { if (app.liveArmed) renderStatus(app); }, 30_000);
}

export function switchTab(app: App, tab: string) {
  $$('.rp-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  $$('.rp-body').forEach((b) => b.classList.toggle('active', b.id === `tab-${tab}`));
  if (tab === 'journal') renderJournal(app);
  if (tab === 'scanner') renderScanner(app);
  if (tab === 'alerts') renderLog(app);
}

// ----------------------------------------------------------------------------
let assetCat: 'all' | Category = 'all';
let assetTarget: number | null = null;
let hotkeyListening = false;

function openAssetPicker(app: App, miniIdx: number | null = null) {
  assetTarget = miniIdx;
  $('assetModal').classList.add('open');
  renderAssetList(app);
  const inp = $<HTMLInputElement>('assetSearchInput');
  inp.value = '';
  inp.focus();
}

function renderAssetList(app: App) {
  const q = $<HTMLInputElement>('assetSearchInput').value.trim().toUpperCase();
  const list = app.assets.filter((a) => (assetCat === 'all' || a.category === assetCat) && (!q || a.symbol.includes(q)));
  list.sort((a, b) => (b.turnover24h ?? 0) - (a.turnover24h ?? 0));
  $('assetCountLbl').textContent = `${list.length} symbols`;
  const starred = (s: string, c: Category) => app.ws.watchlist.some((w) => w.symbol === s && w.category === c);
  $('assetListBox').innerHTML = list.slice(0, 200).map((a) => `<div class="wl-row" data-sym="${esc(a.symbol)}" data-cat="${a.category}">
      <span><span class="star ${starred(a.symbol, a.category) ? 'on' : ''}" data-star="1">★</span><b class="mono">${esc(a.symbol)}</b> <span class="badge badge-cyan">${a.category === 'linear' ? 'PERP' : a.category.toUpperCase()}</span>${a.verified ? '' : ' <span class="txt-muted tiny">(offline rules)</span>'}</span>
      <span class="mono txt-dim">${a.price ? fmtPrice(a.price, a.tick) : ''}</span></div>`).join('') || '<div class="empty">No match</div>';
}

function bindAssetPicker(app: App) {
  $('assetPickerBtn').addEventListener('click', () => openAssetPicker(app, null));
  $('assetSearchInput').addEventListener('input', () => renderAssetList(app));
  $$('.asset-cat').forEach((b) => b.addEventListener('click', () => {
    assetCat = b.dataset.cat as any;
    $$('.asset-cat').forEach((x) => x.classList.toggle('active', x === b));
    renderAssetList(app);
  }));
  $('assetListBox').addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const row = t.closest<HTMLElement>('.wl-row');
    if (!row) return;
    const sym = row.dataset.sym!, cat = row.dataset.cat as Category;
    if (t.dataset.star) {
      const wl = app.ws.watchlist;
      const i = wl.findIndex((w) => w.symbol === sym && w.category === cat);
      if (i >= 0) wl.splice(i, 1); else wl.push({ symbol: sym, category: cat });
      app.save(); renderAssetList(app); renderTape(app);
      return;
    }
    $('assetModal').classList.remove('open');
    if (assetTarget !== null) { app.setMini(assetTarget, { symbol: sym, category: cat }); assetTarget = null; return; }
    app.selectAsset(sym, cat);
  });
}

// ----------------------------------------------------------------------------
async function refreshKeyStatus(app: App) {
  const lbl = $('keyStatusLbl');
  if (!bridge) { lbl.textContent = 'Desktop app required'; return; }
  const s = await bridge.keysStatus();
  lbl.innerHTML = s.hasKeys
    ? `<span class="txt-green">Key ${esc(s.keyHint)} loaded</span> · ${s.env?.toUpperCase()}${s.remembered ? ' · remembered (encrypted)' : ' · this session only'}`
    : '<span class="txt-amber">No API key set</span>';
  $<HTMLInputElement>('keyRememberChk').disabled = !s.encryptionAvailable;
  $('liveStatusLbl').textContent = `Live account: ${app.liveStatus}`;
}

function bindConnection(app: App) {
  const ws = app.ws;
  $('connBtn').addEventListener('click', () => {
    $<HTMLSelectElement>('feedEnvSelect').value = ws.feedEnv;
    $<HTMLSelectElement>('execModeSelect').value = ws.execMode;
    $<HTMLInputElement>('confirmLiveChk').checked = ws.confirmLiveOrders;
    $<HTMLSelectElement>('posModeSelect').value = ws.positionMode;
    $<HTMLInputElement>('browserProxyInput').value = ws.browserProxy;
    $('desktopOnlyNote').classList.toggle('hidden', isDesktop);
    $('browserProxyRow').classList.toggle('hidden', isDesktop);
    $('keysSection').classList.toggle('hidden', !isDesktop);
    $<HTMLSelectElement>('execModeSelect').disabled = !isDesktop;
    refreshKeyStatus(app);
    $('connModal').classList.add('open');
  });
  $('saveKeysBtn').addEventListener('click', async () => {
    if (!bridge) return;
    const env = $<HTMLSelectElement>('feedEnvSelect').value === 'mainnet' ? 'mainnet' : 'demo';
    const r = await bridge.setKeys({
      apiKey: $<HTMLInputElement>('apiKeyInput').value,
      apiSecret: $<HTMLInputElement>('apiSecretInput').value,
      env, remember: $<HTMLInputElement>('keyRememberChk').checked
    });
    $<HTMLInputElement>('apiSecretInput').value = '';
    app.ui.toast(r.ok ? `Keys saved for ${env.toUpperCase()}` : `Keys not saved: ${r.error}`);
    refreshKeyStatus(app);
  });
  $('clearKeysBtn').addEventListener('click', async () => {
    if (!bridge) return;
    await bridge.clearKeys();
    $<HTMLInputElement>('apiKeyInput').value = '';
    if (ws.execMode === 'live') await app.setExecution(ws.feedEnv, 'paper');
    refreshKeyStatus(app);
  });
  $('resetPaperBtn').addEventListener('click', async () => {
    if (await app.ui.confirm('Reset paper account?', 'Sets paper balance back to $100,000 and closes all paper positions/orders. Journal is kept.', 'Reset')) app.paper.resetAccount();
  });
  $('applyConnBtn').addEventListener('click', async () => {
    const feed = $<HTMLSelectElement>('feedEnvSelect').value as typeof ws.feedEnv;
    let exec = $<HTMLSelectElement>('execModeSelect').value as 'paper' | 'live';
    ws.confirmLiveOrders = $<HTMLInputElement>('confirmLiveChk').checked;
    const pm = $<HTMLSelectElement>('posModeSelect').value as 'oneway' | 'hedge';
    if (pm !== ws.positionMode) {
      if (app.broker.positions.size) { app.ui.toast('Close all positions before changing position mode'); return; }
      ws.positionMode = pm;
    }
    ws.browserProxy = $<HTMLInputElement>('browserProxyInput').value.trim();
    setBrowserProxy(ws.browserProxy);
    if (exec === 'live') {
      if (!bridge) exec = 'paper';
      else if (feed === 'sim') { app.ui.toast('Live execution needs a Bybit feed (demo or mainnet)'); return; }
      else {
        const s = await bridge.keysStatus();
        if (!s.hasKeys) { app.ui.toast('Save API keys first'); return; }
        if (s.env !== feed) { app.ui.toast(`Your keys are for ${s.env?.toUpperCase()} — re-save them for ${feed.toUpperCase()}`); return; }
        if (feed === 'mainnet' && !(await app.ui.confirm('Enable LIVE MAINNET trading?', 'Orders will use <b>real money</b> on Bybit mainnet. SL/TP are attached on the exchange. Make sure your API key has no withdrawal permission.', 'Enable mainnet'))) return;
      }
    }
    app.save();
    $('connModal').classList.remove('open');
    await app.setExecution(feed, exec);
    app.ui.toast(`Feed: ${feed.toUpperCase()} · Execution: ${exec.toUpperCase()}`);
  });
}

// ----------------------------------------------------------------------------
function bindSettings(app: App) {
  const ws = app.ws;
  const n = ws.notify;
  $('settingsBtn').addEventListener('click', () => { openSettings(app); });
  $$('.set-tab').forEach((b) => b.addEventListener('click', () => {
    $$('.set-tab').forEach((x) => x.classList.toggle('active', x === b));
    $$('.set-page').forEach((p) => p.classList.toggle('hidden', p.id !== `stab-${b.dataset.stab}`));
    if (b.dataset.stab === 'record') refreshRecStats();
    if (b.dataset.stab === 'app') refreshAppInfo();
  }));
  const chk = (id: string, get: () => boolean, set: (v: boolean) => void) => {
    const el = $<HTMLInputElement>(id);
    el.checked = get();
    el.addEventListener('change', () => { set(el.checked); app.save(); });
  };
  chk('nDesktopChk', () => n.desktop, (v) => {
    n.desktop = v;
    if (v && !bridge && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  });
  chk('nScanChk', () => n.scanHits, (v) => (n.scanHits = v));
  chk('nAlertChk', () => n.priceAlerts, (v) => (n.priceAlerts = v));
  chk('nTelegramChk', () => n.telegram, (v) => (n.telegram = v));
  chk('recFootprintChk', () => ws.recordFootprints, (v) => { ws.recordFootprints = v; app.connectFeed(); });
  const nmin = $<HTMLInputElement>('nScanMin');
  nmin.value = String(n.scanMinScore);
  nmin.addEventListener('input', () => { n.scanMinScore = Math.max(55, Math.min(100, Number(nmin.value) || 70)); app.save(); });
  const tr = $<HTMLSelectElement>('nTradesSelect');
  tr.value = n.trades;
  tr.addEventListener('change', () => { n.trades = tr.value as any; app.save(); });

  // Telegram
  const tgStatus = async () => {
    if (!bridge) return;
    const s = await bridge.telegramStatus();
    $('tgStatusLbl').innerHTML = s.configured ? `<span class="txt-green">Bot ${esc(s.tokenHint)} → chat ${esc(s.chatId)}</span>` : '<span class="txt-amber">Not configured</span>';
  };
  (bindSettings as any).tgStatus = tgStatus;
  $('tgSaveBtn').addEventListener('click', async () => {
    if (!bridge) return;
    const r = await bridge.telegramSet($<HTMLInputElement>('tgTokenInput').value, $<HTMLInputElement>('tgChatInput').value);
    $<HTMLInputElement>('tgTokenInput').value = '';
    app.ui.toast(r.ok ? 'Telegram saved' : `Telegram: ${r.error}`);
    tgStatus();
  });
  $('tgTestBtn').addEventListener('click', async () => {
    if (!bridge) return;
    const r = await bridge.telegramSend(`✅ DeepFlow Pro test message (${new Date().toLocaleString()})`);
    app.ui.toast(r.ok ? 'Test message sent — check Telegram' : `Telegram failed: ${r.error}`);
  });
  $('tgClearBtn').addEventListener('click', async () => { if (bridge) { await bridge.telegramClear(); tgStatus(); } });

  // Hotkeys
  renderHotkeys(app);
  $('hotkeyResetBtn').addEventListener('click', () => { ws.hotkeys = { ...DEFAULT_WORKSPACE.hotkeys }; app.save(); renderHotkeys(app); });

  // App & updates
  $('checkUpdateBtn').addEventListener('click', async () => { if (bridge) showUpdate(await bridge.checkUpdates()); });
  $('installUpdateBtn').addEventListener('click', () => bridge?.installUpdate());
  $('openLogsBtn').addEventListener('click', () => bridge?.openLogs());
  bridge?.onUpdate((s) => {
    showUpdate(s);
    if (s.state === 'ready') app.log(`Update ${s.version ?? ''} downloaded — restart from ⚙ Settings → App to install`, 'ok');
  });
}

function showUpdate(s: { state: string; detail?: string; version?: string; percent?: number }) {
  const txt: Record<string, string> = {
    disabled: 'Auto-update off', idle: 'Up to date check pending', checking: 'Checking for updates…', none: 'You have the latest version',
    downloading: `Downloading ${s.version ?? 'update'}… ${s.percent ?? 0}%`, ready: `Version ${s.version ?? ''} ready to install`, error: 'Update check failed'
  };
  $('updateStatusLbl').textContent = `${txt[s.state] ?? s.state}${s.detail ? ` — ${s.detail}` : ''}`;
  $('installUpdateBtn').classList.toggle('hidden', s.state !== 'ready');
}

async function refreshAppInfo() {
  if (!bridge) { $('appInfoLbl').textContent = 'Browser preview — updates and log files need the desktop app.'; $('updateStatusLbl').textContent = ''; return; }
  const i = await bridge.appInfo();
  $('appInfoLbl').innerHTML = `DeepFlow Pro <b>v${esc(i.version)}</b> ${i.packaged ? '(installed)' : '(development)'} · logs: <span class="txt-dim">${esc(i.logDir)}</span>`;
  showUpdate(i.update);
}

async function refreshRecStats() {
  const s = await footprintStats();
  $('recStatsLbl').textContent = `${s.minutes.toLocaleString()} recorded minutes across ${s.symbols} symbol(s)`;
}

function openSettings(app: App) {
  $('tgDesktopOnly').classList.toggle('hidden', !!bridge);
  $('tgSection').classList.toggle('hidden', !bridge);
  ((bindSettings as any).tgStatus as (() => void) | undefined)?.();
  renderHotkeys(app);
  $('settingsModal').classList.add('open');
}

function renderHotkeys(app: App) {
  const ws = app.ws;
  const box = $('hotkeyList');
  box.innerHTML = (Object.keys(HOTKEY_LABELS) as HotkeyAction[]).map((a) =>
    `<span>${esc(HOTKEY_LABELS[a])}</span><span class="key-box" data-hk="${a}">${esc((ws.hotkeys[a] || '—').toUpperCase())}</span>`).join('');
  box.querySelectorAll<HTMLElement>('[data-hk]').forEach((el) => {
    el.onclick = () => {
      box.querySelectorAll('.key-box').forEach((x) => x.classList.remove('listening'));
      el.classList.add('listening');
      el.textContent = 'press key…';
      hotkeyListening = true;
      const onKey = (e: KeyboardEvent) => {
        e.preventDefault(); e.stopPropagation();
        window.removeEventListener('keydown', onKey, true);
        hotkeyListening = false;
        const k = e.key.toLowerCase();
        if (k !== 'escape' && /^[a-z0-9.,/;[\]]$/.test(k)) {
          const action = el.dataset.hk as HotkeyAction;
          for (const other of Object.keys(ws.hotkeys) as HotkeyAction[]) if (other !== action && ws.hotkeys[other] === k) ws.hotkeys[other] = '';
          ws.hotkeys[action] = k;
          app.save();
        }
        renderHotkeys(app);
      };
      window.addEventListener('keydown', onKey, true);
    };
  });
}

export { newTicket };
