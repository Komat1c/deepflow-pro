import type { App } from '../app/App';
import type { Drawing, Side } from '../core/types';
import { clamp, fmtPrice, roundTick, uid } from '../core/util';
import { hitTestDrawing } from './drawings';
import { avgBarMs, barIdxToTime } from './viewport';

export interface MenuItem { label: string; cls?: string; action: () => void; }

type Drag =
  | { mode: 'pan'; x0: number; y0: number; right0: number; top0: number; bot0: number }
  | { mode: 'yscale'; y0: number; top0: number; bot0: number }
  | { mode: 'draw' }
  | { mode: 'sl' | 'tp'; side: Side }
  | { mode: 'order'; id: string }
  | { mode: 'ticket-new' }
  | { mode: 'ticket-entry' | 'ticket-sl' | 'ticket-tp' };

export function bindChart(app: App, cv: HTMLCanvasElement, openMenu: (x: number, y: number, items: MenuItem[]) => void, closeMenu: () => void) {
  let drag: Drag | null = null;
  const vp = app.vp;
  const local = (e: { clientX: number; clientY: number }) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  // touch state: active pointers (pinch), long-press timer, double-tap on the price axis
  const pointers = new Map<number, { x: number; y: number }>();
  let pinch: { d0: number; barW0: number; anchor: number; midX: number } | null = null;
  let press: { timer: number; x: number; y: number; cx: number; cy: number } | null = null;
  let lastAxisTap = 0;
  const cancelPress = () => { if (press) { clearTimeout(press.timer); press = null; } };
  const durMs = () => avgBarMs(app.bars, app.tfMs);
  const inPlot = (x: number, y: number) => x >= 0 && x < vp.plotW && y >= 0 && y < vp.plotH;

  const hitLine = (y: number): Drag | null => {
    const tol = 7;
    const t = app.ticket;
    if (t) {
      if (Math.abs(y - vp.priceToY(t.sl)) <= tol) return { mode: 'ticket-sl' };
      if (Math.abs(y - vp.priceToY(t.tp)) <= tol) return { mode: 'ticket-tp' };
      if (Math.abs(y - vp.priceToY(t.entry)) <= tol) return { mode: 'ticket-entry' };
    }
    for (const p of app.positionsHere()) {
      if (p.sl !== null && Math.abs(y - vp.priceToY(p.sl)) <= tol) return { mode: 'sl', side: p.side };
      if (p.tp !== null && Math.abs(y - vp.priceToY(p.tp)) <= tol) return { mode: 'tp', side: p.side };
    }
    const o = app.broker.orders.find((o) => o.symbol === app.ws.symbol && Math.abs(y - vp.priceToY(o.price)) <= tol);
    return o ? { mode: 'order', id: o.id } : null;
  };

  /** keep the ticket's target at the configured R:R when the stop moves */
  const retarget = () => {
    const t = app.ticket;
    if (!t) return;
    const d = Math.abs(t.entry - t.sl);
    t.tp = roundTick(t.side === 'long' ? t.entry + d * app.ws.sizer.rr : t.entry - d * app.ws.sizer.rr, app.tick);
  };

  cv.addEventListener('pointerdown', (e) => {
    closeMenu();
    if (e.button !== 0) return;
    const { x, y } = local(e);
    pointers.set(e.pointerId, { x, y });
    try { cv.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    if (pointers.size === 2) {
      // second finger: switch to pinch-zoom
      cancelPress();
      drag = null;
      const [a, b] = [...pointers.values()];
      const midX = Math.min((a.x + b.x) / 2, vp.plotW);
      pinch = { d0: Math.max(10, Math.abs(a.x - b.x)), barW0: vp.barW, anchor: vp.xToBar(midX), midX };
      return;
    }
    const price = roundTick(vp.yToPrice(y), app.tick);
    const touch = e.pointerType === 'touch';

    if (touch && x >= vp.plotW && y < vp.plotH) {
      const now = Date.now();
      if (now - lastAxisTap < 320) { vp.autoY = true; vp.fitY(app.bars, app.tick); app.chartDirty = true; app.ui.renderStatus(); lastAxisTap = 0; return; }
      lastAxisTap = now;
    }
    if (touch && app.activeTool === 'cursor' && inPlot(x, y)) {
      press = { x, y, cx: e.clientX, cy: e.clientY, timer: window.setTimeout(() => { drag = null; press = null; openContext(e.clientX, e.clientY); }, 550) };
    }

    if (x >= vp.plotW && y < vp.plotH) {
      vp.autoY = false;
      app.ui.renderStatus();
      drag = { mode: 'yscale', y0: y, top0: vp.priceTop, bot0: vp.priceBot };
      return;
    }
    if (!inPlot(x, y)) return;
    if (e.altKey) { app.limitOrder(price <= app.lastPrice ? 'long' : 'short', price); return; }

    if (app.activeTool === 'long' || app.activeTool === 'short') {
      app.ticket = { side: app.activeTool, entry: price, sl: price, tp: price };
      drag = { mode: 'ticket-new' };
      return;
    }
    if (app.activeTool !== 'cursor') {
      const t = barIdxToTime(app.bars, vp.xToBar(x), durMs());
      if (app.activeTool === 'alert') { app.addAlert(price); setTool(app, 'cursor'); return; }
      if (app.activeTool === 'hline') {
        app.addDrawing({ id: uid('d'), type: 'hline', t1: t, t2: t, p1: price, p2: price });
        setTool(app, 'cursor');
        return;
      }
      app.draft = { id: uid('d'), type: app.activeTool as Drawing['type'], t1: t, t2: t, p1: price, p2: price };
      drag = { mode: 'draw' };
      return;
    }

    const line = hitLine(y);
    if (line) { drag = line; cv.style.cursor = 'ns-resize'; return; }

    app.selectedDrawingId = hitTestDrawing(app.drawings, x, y, app.bars, vp, durMs());
    drag = { mode: 'pan', x0: x, y0: y, right0: vp.rightBarIdx, top0: vp.priceTop, bot0: vp.priceBot };
    cv.style.cursor = 'grabbing';
    app.chartDirty = true;
  });

  window.addEventListener('pointermove', (e) => {
    const { x, y } = local(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x, y });
    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.max(10, Math.abs(a.x - b.x));
      vp.barW = clamp(pinch.barW0 * (d / pinch.d0), 4, 140);
      vp.rightBarIdx = pinch.anchor + (vp.plotW - pinch.midX) / vp.barW;
      if (vp.autoY) vp.fitY(app.bars, app.tick);
      app.chartDirty = true;
      return;
    }
    if (press && Math.hypot(x - press.x, y - press.y) > 10) cancelPress();
    const touchPan = e.pointerType === 'touch' && (!drag || drag.mode === 'pan');
    if (!touchPan) { app.hoverX = x; app.hoverY = y; }
    if (!drag) {
      if (inPlot(x, y)) cv.style.cursor = app.activeTool === 'cursor' && hitLine(y) ? 'ns-resize' : 'crosshair';
      app.chartDirty = true;
      return;
    }
    const price = roundTick(vp.yToPrice(y), app.tick);
    const t = app.ticket;
    switch (drag.mode) {
      case 'pan':
        vp.rightBarIdx = drag.right0 - (x - drag.x0) / vp.barW;
        if (vp.autoY) vp.fitY(app.bars, app.tick);
        else { const dp = ((y - drag.y0) / vp.plotH) * (drag.top0 - drag.bot0); vp.priceTop = drag.top0 + dp; vp.priceBot = drag.bot0 + dp; }
        break;
      case 'yscale': {
        const f = clamp(Math.exp((y - drag.y0) * 0.008), 0.15, 8);
        const mid = (drag.top0 + drag.bot0) / 2, half = ((drag.top0 - drag.bot0) / 2) * f;
        vp.priceTop = mid + half; vp.priceBot = mid - half;
        break;
      }
      case 'draw':
        if (app.draft) { app.draft.t2 = barIdxToTime(app.bars, vp.xToBar(x), durMs()); app.draft.p2 = price; }
        break;
      case 'sl': app.dragOverride = { ...app.dragOverride, side: drag.side, sl: price }; break;
      case 'tp': app.dragOverride = { ...app.dragOverride, side: drag.side, tp: price }; break;
      case 'order': app.dragOverride = { orderId: drag.id, orderPrice: price }; break;
      case 'ticket-new':
        if (t) { t.sl = t.side === 'long' ? Math.min(price, t.entry - app.tick) : Math.max(price, t.entry + app.tick); retarget(); }
        break;
      case 'ticket-sl':
        if (t) { t.sl = t.side === 'long' ? Math.min(price, t.entry - app.tick) : Math.max(price, t.entry + app.tick); }
        break;
      case 'ticket-tp':
        if (t) { t.tp = t.side === 'long' ? Math.max(price, t.entry + app.tick) : Math.min(price, t.entry - app.tick); }
        break;
      case 'ticket-entry':
        if (t) { const d = price - t.entry; t.entry = price; t.sl = roundTick(t.sl + d, app.tick); t.tp = roundTick(t.tp + d, app.tick); }
        break;
    }
    if (drag.mode.startsWith('ticket')) app.ui.renderTicket();
    app.chartDirty = true;
  });

  const endPointer = async (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    cancelPress();
    if (pinch) { if (pointers.size < 2) pinch = null; return; }
    if (e.pointerType === 'touch' && (!drag || drag.mode === 'pan')) { app.hoverX = -1; app.hoverY = -1; }
    const d = drag;
    drag = null;
    cv.style.cursor = 'crosshair';
    if (!d) return;
    if (d.mode === 'draw' && app.draft) {
      const dr = app.draft;
      app.draft = null;
      if (dr.t1 !== dr.t2 || dr.p1 !== dr.p2) app.addDrawing(dr);
      setTool(app, 'cursor');
    } else if (d.mode === 'ticket-new' && app.ticket) {
      const t = app.ticket;
      if (Math.abs(t.entry - t.sl) < app.tick * 2) {
        // simple click: use the sizer's stop for this side
        const dist = app.stopDistance(t.side).dist;
        t.sl = roundTick(t.side === 'long' ? t.entry - dist : t.entry + dist, app.tick);
        retarget();
      }
      setTool(app, 'cursor');
      app.ui.renderTicket();
    } else if ((d.mode === 'sl' || d.mode === 'tp') && app.dragOverride) {
      const p = app.positionsHere().find((x) => x.side === d.side);
      const ov = app.dragOverride;
      if (p) await app.setStops(p.side, ov.sl ?? p.sl, ov.tp ?? p.tp);
      app.dragOverride = null;
    } else if (d.mode === 'order' && app.dragOverride?.orderPrice !== undefined) {
      await app.amendOrder(d.id, app.dragOverride.orderPrice);
      app.dragOverride = null;
    }
    app.chartDirty = true;
  };
  window.addEventListener('pointerup', endPointer);
  window.addEventListener('pointercancel', endPointer);

  cv.addEventListener('dblclick', (e) => {
    const { x } = local(e);
    if (x >= vp.plotW) { vp.autoY = true; vp.fitY(app.bars, app.tick); app.chartDirty = true; app.ui.renderStatus(); }
  });

  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    const { x } = local(e);
    app.zoomBars(e.deltaY < 0 ? 1.12 : 0.89, Math.min(x, vp.plotW));
  }, { passive: false });

  cv.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'touch') { app.hoverX = -1; app.hoverY = -1; app.chartDirty = true; } });

  cv.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (press || pointers.size) return; // touch long-press opens its own menu
    openContext(e.clientX, e.clientY);
  });

  function openContext(clientX: number, clientY: number) {
    const { x, y } = local({ clientX, clientY });
    if (!inPlot(x, y)) return;
    const tick = app.tick;
    const p = roundTick(vp.yToPrice(y), tick);
    const px = fmtPrice(p, tick);
    const items: MenuItem[] = [];
    const hit = hitLine(y);
    if (hit?.mode === 'order') items.push({ label: '✕ Cancel limit order', cls: 'txt-red', action: () => app.cancelOrder(hit.id) });
    const qL = app.sizer('long', undefined, p).qty, qS = app.sizer('short', undefined, p).qty;
    const buy: MenuItem = { label: `▲ Buy limit ${qL} @ ${px}`, cls: 'txt-green', action: () => app.limitOrder('long', p) };
    const sell: MenuItem = { label: `▼ Sell limit ${qS} @ ${px}`, cls: 'txt-red', action: () => app.limitOrder('short', p) };
    items.push(...(p <= app.lastPrice ? [buy, sell] : [sell, buy]));
    items.push({ label: `📐 Long ticket from ${px}`, cls: 'txt-green', action: () => newTicket(app, 'long', p) });
    items.push({ label: `📐 Short ticket from ${px}`, cls: 'txt-red', action: () => newTicket(app, 'short', p) });
    for (const pos of app.positionsHere()) {
      const tag = app.positionsHere().length > 1 ? ` (${pos.side})` : '';
      items.push({ label: `↕ Move SL${tag} → ${px}`, cls: 'txt-amber', action: () => app.setStops(pos.side, p, pos.tp) });
      items.push({ label: `↕ Move TP${tag} → ${px}`, cls: 'txt-cyan', action: () => app.setStops(pos.side, pos.sl, p) });
    }
    items.push({ label: `🔔 Price alert @ ${px}`, cls: 'txt-violet', action: () => app.addAlert(p) });
    const dId = hitTestDrawing(app.drawings, x, y, app.bars, vp, durMs());
    if (dId) {
      app.selectedDrawingId = dId;
      items.push({ label: '⌫ Delete drawing', cls: 'txt-red', action: () => app.deleteDrawing(dId) });
    }
    if (navigator.vibrate) try { navigator.vibrate(12); } catch { /* ignore */ }
    openMenu(clientX, clientY, items);
    app.chartDirty = true;
  }
}

export function newTicket(app: App, side: Side, entry: number) {
  const dist = app.stopDistance(side).dist;
  const sl = roundTick(side === 'long' ? entry - dist : entry + dist, app.tick);
  const tp = roundTick(side === 'long' ? entry + dist * app.ws.sizer.rr : entry - dist * app.ws.sizer.rr, app.tick);
  app.ticket = { side, entry, sl, tp };
  app.ui.renderTicket();
  app.chartDirty = true;
}

export function setTool(app: App, tool: App['activeTool']) {
  app.activeTool = tool;
  document.querySelectorAll<HTMLElement>('.tool-btn[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
}
