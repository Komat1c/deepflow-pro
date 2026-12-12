/**
 * Application controller: owns market data, brokers, scanner, replay, recorders and mini charts,
 * and tells the UI when to redraw.
 */
import { bridge, isDesktop } from '../core/bridge';
import type { Asset, Bar, Category, Drawing, ExecMode, JournalEntry, Level, Position, Side, TradeMgmt, Trade } from '../core/types';
import { clamp, hashSeed, localDayKey, mapLimit, roundTick, uid } from '../core/util';
import { applyTrade, BAR_PARAMS, BYBIT_INTERVAL, createBar, generateSyntheticBars, klinesToBars, TF_MS } from '../data/bars';
import { fetchInstruments, fetchKlines, fetchOpenInterest, fetchTickerInfo, PublicStream, setBrowserProxy, TickerInfo } from '../data/bybitPublic';
import { loadChart, loadFootprints, pruneFootprints, saveChart, saveFootprint } from '../data/historyCache';
import { ARModel, fitAR3 } from '../engine/ar';
import type { BtStats } from '../engine/backtest';
import { applyRecordedFootprints, FootprintRecorder, mergeKlineBars, missingBars, recomputeCvd } from '../engine/footprint';
import { LiquidityHeatmap } from '../engine/heatmap';
import { OrderBook } from '../engine/orderbook';
import { HIT_THRESHOLD, ScanResult } from '../engine/scanner-core';
import type { ScanItem } from '../engine/scanner.worker';
import { analyzeSMC, SmcResult } from '../engine/smc';
import { structureStop } from '../engine/stops';
import { MiniChart } from '../chart/mini';
import { Viewport } from '../chart/viewport';
import { Broker, BrokerContext, NO_MGMT, OrderRequest, posKey, positionsOf } from '../trading/broker';
import { loadJournal, saveJournal } from '../trading/journal';
import { LiveBroker, LiveStatus } from '../trading/liveBroker';
import { PaperBroker } from '../trading/paperBroker';
import { computeSize, guardState, SizerResult } from '../trading/risk';
import { loadWorkspace, saveWorkspace, Workspace } from './workspace';

export const DEFAULT_ASSETS: Asset[] = [
  { symbol: 'BTCUSDT', category: 'linear', price: 96450, tick: 0.1, qtyStep: 0.001, minQty: 0.001 },
  { symbol: 'ETHUSDT', category: 'linear', price: 3420, tick: 0.01, qtyStep: 0.01, minQty: 0.01 },
  { symbol: 'SOLUSDT', category: 'linear', price: 218.5, tick: 0.01, qtyStep: 0.1, minQty: 0.1 },
  { symbol: 'XRPUSDT', category: 'linear', price: 2.42, tick: 0.0001, qtyStep: 1, minQty: 1 },
  { symbol: 'DOGEUSDT', category: 'linear', price: 0.385, tick: 0.00001, qtyStep: 1, minQty: 1 },
  { symbol: 'BNBUSDT', category: 'linear', price: 685, tick: 0.1, qtyStep: 0.01, minQty: 0.01 },
  { symbol: 'SUIUSDT', category: 'linear', price: 4.15, tick: 0.0001, qtyStep: 10, minQty: 10 },
  { symbol: 'AVAXUSDT', category: 'linear', price: 42.8, tick: 0.001, qtyStep: 0.1, minQty: 0.1 },
  { symbol: 'LINKUSDT', category: 'linear', price: 24.6, tick: 0.001, qtyStep: 0.1, minQty: 0.1 },
  { symbol: 'ADAUSDT', category: 'linear', price: 1.08, tick: 0.0001, qtyStep: 1, minQty: 1 },
  { symbol: 'LTCUSDT', category: 'linear', price: 118.4, tick: 0.01, qtyStep: 0.1, minQty: 0.1 },
  { symbol: 'NEARUSDT', category: 'linear', price: 6.45, tick: 0.001, qtyStep: 0.1, minQty: 0.1 },
  { symbol: 'ARBUSDT', category: 'linear', price: 0.94, tick: 0.0001, qtyStep: 0.1, minQty: 0.1 },
  { symbol: 'OPUSDT', category: 'linear', price: 2.18, tick: 0.0001, qtyStep: 0.1, minQty: 0.1 },
  { symbol: 'BTCUSDT', category: 'spot', price: 96445, tick: 0.01, qtyStep: 0.000001, minQty: 0.000048 },
  { symbol: 'ETHUSDT', category: 'spot', price: 3419, tick: 0.01, qtyStep: 0.00001, minQty: 0.00062 },
  { symbol: 'NQ_SIM', category: 'sim', price: 21450, tick: 0.25, qtyStep: 1, minQty: 1 },
  { symbol: 'ES_SIM', category: 'sim', price: 6045, tick: 0.25, qtyStep: 1, minQty: 1 }
];

export const MAJORS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'BNBUSDT', 'SUIUSDT', 'AVAXUSDT', 'LINKUSDT', 'ADAUSDT', 'LTCUSDT', 'NEARUSDT', 'ARBUSDT', 'OPUSDT'];

export type Tone = 'ok' | 'err' | 'amber' | 'cyan' | 'dim';
export interface LogLine { ts: number; msg: string; tone: Tone; }
export type FeedStatus = 'sim' | 'connecting' | 'live' | 'closed' | 'error';

export interface UiHooks {
  renderAll(): void;
  renderAccount(): void;
  renderDom(): void;
  renderTape(): void;
  renderScanner(): void;
  renderJournal(): void;
  renderLog(): void;
  renderStatus(): void;
  renderBacktest(): void;
  renderTicket(): void;
  renderLayout(): void;
  toast(msg: string): void;
  confirm(title: string, body: string, okLabel?: string): Promise<boolean>;
}

export interface DragOverride { side?: Side; sl?: number; tp?: number; orderId?: string; orderPrice?: number; }
export interface Ticket { side: Side; entry: number; sl: number; tp: number; }

export class App {
  ws: Workspace = loadWorkspace();
  assets: Asset[] = DEFAULT_ASSETS.map((a) => ({ ...a }));
  journal: JournalEntry[] = loadJournal();
  logs: LogLine[] = [];
  ui!: UiHooks;

  // ---- main chart model
  bars: Bar[] = [];
  cvd = 0;
  lastPrice = 0;
  sessionVP = new Map<number, Level>();
  tape: Trade[] = [];
  book = new OrderBook();
  heatmap = new LiquidityHeatmap(1000, 7200, 50);
  mtf: { pdh: number | null; pdl: number | null; pwh: number | null; pwl: number | null } = { pdh: null, pdl: null, pwh: null, pwl: null };
  ar: ARModel = { ready: false, forecast: [], regime: 'WARMUP', slope: 0 };
  ticker: TickerInfo | null = null;
  oiSeries: { ts: number; oi: number }[] = [];
  vp = new Viewport();
  chartNotice = '';
  lastCacheSave = 0;
  realBars = 0;

  // ---- drawing / ticket state
  activeTool: 'cursor' | Drawing['type'] | 'alert' | 'long' | 'short' = 'cursor';
  draft: Drawing | null = null;
  selectedDrawingId: string | null = null;
  ticket: Ticket | null = null;
  hoverX = -1;
  hoverY = -1;
  dragOverride: DragOverride | null = null;

  // ---- brokers
  paper: PaperBroker;
  replayBroker: PaperBroker;
  live: LiveBroker | null = null;
  liveStatus: LiveStatus = 'offline';
  liveArmedUntil = 0;

  // ---- feed & recorders
  feedStatus: FeedStatus = 'sim';
  private stream: PublicStream | null = null;
  private simTimer = 0;
  private recorder: FootprintRecorder | null = null;
  private wasDisconnected = false;
  private backfilling = false;

  // ---- mini charts
  minis: MiniChart[] = [];

  // ---- replay
  replay = { active: false, full: [] as Bar[], idx: 0, playing: false, lastStep: 0, speedMs: 550 };

  // ---- scanner & backtest
  scan = { running: false, results: [] as ScanResult[], failed: [] as string[], lastRun: 0, source: '' as string, progress: 0, seen: new Set<string>() };
  backtest = { running: false, progress: 0, stats: [] as BtStats[], symbols: 0, bars: 0, tf: '', htf: '', ranAt: 0, source: '' };
  private worker: Worker | null = null;
  private jobId = 0;
  private scanTimer = 0;

  // ---- render scheduling
  chartDirty = true;
  uiDirty = true;
  private lastUi = 0;
  private smcCache: { key: string; at: number; res: SmcResult } | null = null;
  private loadSeq = 0;

  constructor() {
    const ctx = (mode: ExecMode): BrokerContext => ({
      asset: (s) => this.asset(s),
      log: (m, t) => this.log(m, t),
      toast: (m) => this.ui?.toast(m),
      chime: (f, d) => this.chime(f, d),
      changed: () => { this.uiDirty = true; this.chartDirty = true; },
      record: (e) => this.record({ ...e, mode }),
      event: (kind, text) => {
        const t = this.ws.notify.trades;
        if (t === 'all' || (t === 'live' && mode === 'live')) this.notify(kind === 'close' ? 'Trade closed' : kind === 'partial' ? 'Partial take-profit' : 'Order filled', text);
      }
    });
    this.paper = new PaperBroker('paper', ctx('paper'), 'deepflow_v10_paper_account');
    this.replayBroker = new PaperBroker('replay', ctx('replay'), null);
    if (isDesktop) {
      this.live = new LiveBroker(ctx('live'), (s, detail) => {
        this.liveStatus = s;
        if (detail) this.log(`Live account: ${s} ${detail}`, s === 'authed' ? 'ok' : 'amber');
        this.ui?.renderStatus();
        this.uiDirty = true;
      });
    }
    this.applyPositionMode();
    setBrowserProxy(this.ws.browserProxy);
  }

  // =====================================================================
  // helpers
  // =====================================================================
  asset(symbol = this.ws.symbol, category: Category = this.ws.category): Asset {
    return this.assets.find((a) => a.symbol === symbol && a.category === category)
      ?? this.assets.find((a) => a.symbol === symbol)
      ?? { symbol, category, price: 100, tick: 0.01, qtyStep: 0.001, minQty: 0.001 };
  }
  get tick() { return this.asset().tick; }
  get isSim() { return this.ws.feedEnv === 'sim' || this.ws.category === 'sim'; }
  get tfMs() { return TF_MS[this.ws.barParam] ?? 60_000; }
  get drawings(): Drawing[] {
    const k = this.ws.symbol;
    if (!Array.isArray(this.ws.drawingsBySymbol[k])) this.ws.drawingsBySymbol[k] = [];
    return this.ws.drawingsBySymbol[k];
  }
  get execMode(): ExecMode { return this.replay.active ? 'replay' : this.ws.execMode; }
  get broker(): Broker {
    if (this.replay.active) return this.replayBroker;
    if (this.ws.execMode === 'live' && this.live) return this.live;
    return this.paper;
  }
  get liveArmed() { return this.liveArmedUntil > Date.now(); }
  /** positions on the chart's symbol (two in hedge mode) */
  positionsHere(): Position[] { return positionsOf(this.broker, this.ws.symbol); }

  save() { saveWorkspace(this.ws); }

  applyPositionMode() {
    const hedge = this.ws.positionMode === 'hedge';
    this.paper.hedge = hedge;
    this.replayBroker.hedge = hedge;
    if (this.live) this.live.hedge = hedge;
  }

  log(msg: string, tone: Tone = 'dim') {
    this.logs.unshift({ ts: Date.now(), msg, tone });
    if (this.logs.length > 300) this.logs.pop();
    bridge?.log(tone === 'err' ? 'error' : tone === 'amber' ? 'warn' : 'info', msg);
    this.ui?.renderLog();
  }

  private audio: AudioContext | null = null;
  chime(freq = 720, dur = 0.09) {
    try {
      this.audio ??= new AudioContext();
      const o = this.audio.createOscillator();
      const g = this.audio.createGain();
      o.frequency.value = freq;
      g.gain.value = 0.04;
      o.connect(g); g.connect(this.audio.destination);
      o.start(); o.stop(this.audio.currentTime + dur);
    } catch { /* audio unavailable */ }
  }

  /** Desktop notification + optional Telegram message. */
  notify(title: string, body: string) {
    const n = this.ws.notify;
    if (n.desktop) {
      if (bridge) bridge.notifyDesktop(title, body);
      else if ('Notification' in window) {
        if (Notification.permission === 'granted') new Notification(title, { body });
        else if (Notification.permission !== 'denied') Notification.requestPermission();
      }
    }
    if (n.telegram && bridge) {
      bridge.telegramSend(`${title}\n${body}`).then((r) => { if (!r.ok) this.log(`Telegram: ${r.error}`, 'amber'); });
    }
  }

  record(e: JournalEntry) {
    this.journal.unshift(e);
    saveJournal(this.journal);
    this.ui?.renderJournal();
    this.uiDirty = true;
  }

  // =====================================================================
  // boot
  // =====================================================================
  async init(ui: UiHooks) {
    this.ui = ui;
    this.log(`DeepFlow Pro v11 ready (${isDesktop ? 'desktop' : 'browser preview — live trading disabled'})`, 'ok');
    window.addEventListener('error', (e) => bridge?.log('error', `Renderer: ${e.message} @ ${e.filename}:${e.lineno}`));
    window.addEventListener('unhandledrejection', (e) => bridge?.log('error', `Renderer unhandled: ${String((e.reason as Error)?.stack ?? e.reason)}`));
    bridge?.onResume(() => this.onResume());
    await this.loadChart();
    this.connectFeed();
    if (!this.isSim) this.refreshMarketMeta();
    this.setupWorker();
    this.runScan();
    this.rebuildMinis();
    pruneFootprints().then((n) => { if (n) this.log(`Pruned ${n} old footprint minutes`, 'dim'); });
    requestAnimationFrame((t) => this.loop(t));
    window.setInterval(() => { if (!this.isSim) this.refreshTickers(); }, 20_000);
    window.setInterval(() => { if (!this.isSim) this.refreshDerivs(); }, 15_000);
    window.setInterval(() => this.recorder?.tick_(Date.now()), 5_000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { this.chartDirty = true; this.checkGap(); } });
  }

  async refreshMarketMeta() {
    try {
      const [lin, spot] = await Promise.all([fetchInstruments('linear'), fetchInstruments('spot').catch(() => [] as Asset[])]);
      const sims = this.assets.filter((a) => a.category === 'sim');
      const merged = new Map<string, Asset>();
      for (const a of [...lin, ...spot]) {
        const prev = this.assets.find((x) => x.symbol === a.symbol && x.category === a.category);
        merged.set(`${a.category}:${a.symbol}`, { ...a, price: prev?.price ?? 0 });
      }
      this.assets = [...merged.values(), ...sims];
      this.log(`Loaded ${lin.length} perps / ${spot.length} spot instruments from Bybit`, 'ok');
      await this.refreshTickers();
      this.uiDirty = true;
    } catch (err) {
      this.log(`Instrument list unavailable (${(err as Error).message}). Live orders stay blocked until it loads.`, 'err');
    }
  }

  async refreshTickers() {
    try {
      const rows = await fetchTickerInfo('linear');
      const map = new Map(rows.map((r) => [r.symbol, r]));
      for (const a of this.assets) {
        if (a.category !== 'linear') continue;
        const t = map.get(a.symbol);
        if (t) { a.price = t.lastPrice; a.turnover24h = t.turnover24h; a.chg24hPct = t.chg24hPct; }
      }
      if (this.ws.category === 'linear') this.ticker = map.get(this.ws.symbol) ?? this.ticker;
      this.ui?.renderTape();
    } catch { /* non-critical */ }
  }

  /** Funding / open interest for the chart symbol. */
  async refreshDerivs() {
    if (this.ws.category !== 'linear') { this.ticker = null; this.oiSeries = []; return; }
    try {
      const [t] = await fetchTickerInfo('linear', this.ws.symbol);
      this.ticker = t ?? null;
      if (this.ws.ind.showOI && this.ws.barType === 'time') this.oiSeries = await fetchOpenInterest(this.ws.symbol, this.ws.barParam, 200);
      this.chartDirty = true;
    } catch { /* non-critical */ }
  }

  // =====================================================================
  // chart data
  // =====================================================================
  chartKey() { return `${this.ws.symbol}|${this.ws.category}|${this.ws.barType}|${this.ws.barParam}|${this.isSim ? 'sim' : 'live'}`; }

  private setBars(bars: Bar[], cvd: number) {
    this.bars = bars;
    this.cvd = cvd;
    this.lastPrice = bars.length ? bars[bars.length - 1].close : this.asset().price;
    this.rebuildSessionVP();
    this.smcCache = null;
    this.vp.minSpan = this.tick * 4;
    this.vp.scrollToEnd(bars.length);
    this.vp.autoY = true;
    this.vp.fitY(bars, this.tick);
    this.ar = fitAR3(bars);
    this.realBars = bars.filter((b) => b.deltaReal).length;
    this.chartDirty = true;
    this.uiDirty = true;
  }

  rebuildSessionVP() {
    this.sessionVP = new Map();
    for (const b of this.bars) {
      b.levels.forEach((lv, k) => {
        const sv = this.sessionVP.get(k);
        if (sv) { sv.bid += lv.bid; sv.ask += lv.ask; } else this.sessionVP.set(k, { price: lv.price, bid: lv.bid, ask: lv.ask });
      });
    }
  }

  async loadChart() {
    const seq = ++this.loadSeq;
    const ws = this.ws;
    const a = this.asset();
    this.chartNotice = '';
    this.tape = [];
    this.book.reset();
    this.heatmap.clear();
    this.ticket = null;
    this.mtf = { pdh: null, pdl: null, pwh: null, pwl: null };
    this.ticker = null;
    this.oiSeries = [];

    if (!this.isSim) {
      if (ws.barType === 'time') {
        try {
          const rows = await fetchKlines(ws.symbol, ws.category as 'linear' | 'spot', BYBIT_INTERVAL[ws.barParam] ?? '5', 300);
          if (seq !== this.loadSeq) return;
          const { bars } = klinesToBars(rows, a.tick, this.tfMs, { dropForming: false });
          // upgrade bars we have real recorded orderflow for
          const minutes = await loadFootprints(ws.symbol, bars[0]?.ts ?? 0, Date.now());
          if (seq !== this.loadSeq) return;
          const real = applyRecordedFootprints(bars, minutes, this.tfMs);
          const cvd = recomputeCvd(bars);
          this.setBars(bars, cvd);
          this.log(`Loaded ${bars.length} ${ws.barParam} candles for ${ws.symbol}${real ? ` — ${real} with REAL recorded footprints` : ''}`, 'ok');
          this.fetchMTF();
          this.refreshDerivs();
          return;
        } catch (err) {
          this.log(`Bybit klines failed for ${ws.symbol}: ${(err as Error).message}`, 'err');
        }
      }
      const cached = await loadChart(this.chartKey());
      if (seq !== this.loadSeq) return;
      if (cached) {
        this.setBars(cached.bars, cached.cvd);
        this.lastCacheSave = cached.savedAt;
        this.log(`Restored ${cached.bars.length} cached bars for ${ws.symbol}`, 'ok');
      } else {
        this.setBars([], 0);
        this.chartNotice = ws.barType === 'time' ? 'Could not load history from Bybit. Waiting for live trades…' : `Building ${ws.barParam} bars from live trades…`;
      }
      this.fetchMTF();
      this.refreshDerivs();
      return;
    }

    const cached = ws.autoSaveHistory ? await loadChart(this.chartKey()) : null;
    if (seq !== this.loadSeq) return;
    if (cached && cached.bars.at(-1)!.ts > Date.now() - 6 * 3_600_000) {
      this.setBars(cached.bars, cached.cvd);
      this.lastCacheSave = cached.savedAt;
    } else {
      const g = generateSyntheticBars(a.price, a.tick, this.tfMs, 150);
      this.setBars(g.bars, g.cvd);
    }
    this.fetchMTF();
    this.seedSimBook();
  }

  private async fetchMTF() {
    if (!this.isSim) {
      try {
        const cat = this.ws.category as 'linear' | 'spot';
        const [d, w] = await Promise.all([fetchKlines(this.ws.symbol, cat, 'D', 3), fetchKlines(this.ws.symbol, cat, 'W', 3)]);
        if (d[1]) { this.mtf.pdh = Number(d[1][2]); this.mtf.pdl = Number(d[1][3]); }
        if (w[1]) { this.mtf.pwh = Number(w[1][2]); this.mtf.pwl = Number(w[1][3]); }
        this.chartDirty = true;
      } catch { /* no fake levels on live data */ }
      return;
    }
    if (this.bars.length < 10) return;
    const half = this.bars.slice(0, Math.floor(this.bars.length / 2));
    this.mtf.pdh = Math.max(...half.map((b) => b.high));
    this.mtf.pdl = Math.min(...half.map((b) => b.low));
    this.mtf.pwh = Math.max(...this.bars.map((b) => b.high));
    this.mtf.pwl = Math.min(...this.bars.map((b) => b.low));
  }

  async saveHistory(force = false) {
    if (this.replay.active || !this.bars.length) return;
    if (!force && !this.ws.autoSaveHistory) return;
    this.lastCacheSave = await saveChart(this.chartKey(), this.bars, this.cvd, this.lastPrice);
  }

  // ---- gap repair -------------------------------------------------------
  private onResume() {
    this.log('Computer woke up — reconnecting and filling any missing candles', 'cyan');
    this.connectFeed();
    for (const m of this.minis) m.load();
    this.checkGap(true);
  }

  /** Fetch candles missed while disconnected / asleep and merge them in. */
  async checkGap(force = false) {
    if (this.isSim || this.ws.barType !== 'time' || this.replay.active || this.backfilling || !this.bars.length) return;
    const last = this.bars[this.bars.length - 1];
    const missing = missingBars(last.ts, this.tfMs, Date.now());
    if (!force && missing < 1) return;
    this.backfilling = true;
    try {
      const limit = Math.min(1000, missing + 3);
      const rows = await fetchKlines(this.ws.symbol, this.ws.category as 'linear' | 'spot', BYBIT_INTERVAL[this.ws.barParam] ?? '5', limit);
      const { bars } = klinesToBars(rows, this.tick, this.tfMs, { dropForming: false });
      const added = mergeKlineBars(this.bars, bars);
      if (added) {
        const minutes = await loadFootprints(this.ws.symbol, bars[0].ts, Date.now());
        applyRecordedFootprints(this.bars, minutes, this.tfMs);
        this.cvd = recomputeCvd(this.bars);
        if (this.bars.length > 600) this.bars.splice(0, this.bars.length - 600);
        this.rebuildSessionVP();
        this.smcCache = null;
        if (this.vp.isAtEnd(this.bars.length - added)) this.vp.scrollToEnd(this.bars.length);
        this.ar = fitAR3(this.bars);
        this.log(`Filled ${added} missing ${this.ws.barParam} candle(s) after a disconnect`, 'ok');
        this.chartDirty = this.uiDirty = true;
      }
    } catch (err) {
      this.log(`Gap fill failed: ${(err as Error).message}`, 'amber');
    } finally {
      this.backfilling = false;
    }
  }

  /** Cached SMC analysis: recomputed on bar close, settings change, or at most every 750 ms while a bar forms. */
  smc(): SmcResult {
    const ind = this.ws.ind;
    const last = this.bars[this.bars.length - 1];
    const key = `${this.bars.length}|${this.bars[0]?.ts}|${last?.ts}|${ind.smcSwingLen}|${ind.smcObMit}|${ind.fvgAutoThresh}`;
    const now = performance.now();
    if (this.smcCache && this.smcCache.key === key && now - this.smcCache.at < 750) return this.smcCache.res;
    const res = analyzeSMC(this.bars, { swingLen: ind.smcSwingLen, internalLen: 5, eqLen: 3, eqThresholdAtr: 0.12, obMitigation: ind.smcObMit, fvgAutoThreshold: ind.fvgAutoThresh });
    this.smcCache = { key, at: now, res };
    return res;
  }
  invalidateSmc() { this.smcCache = null; this.chartDirty = true; }

  // =====================================================================
  // feed
  // =====================================================================
  connectFeed() {
    this.stream?.stop();
    this.stream = null;
    this.recorder?.gap();
    this.recorder = null;
    window.clearInterval(this.simTimer);
    if (this.isSim) {
      this.feedStatus = 'sim';
      this.simTimer = window.setInterval(() => this.simTick(), 350);
    } else {
      const cat = this.ws.category === 'spot' ? 'spot' : 'linear';
      const symbol = this.ws.symbol;
      if (this.ws.recordFootprints) {
        this.recorder = new FootprintRecorder(symbol, this.tick, (f) => { saveFootprint(f); });
      }
      this.stream = new PublicStream(cat, symbol, {
        onTrade: (p, s, b, t) => { this.recorder?.onTrade(p, s, b, t); this.ingestTrade(p, s, b, t); },
        onBook: (m) => { this.book.apply(m); this.uiDirty = true; },
        onStatus: (s, d) => {
          this.feedStatus = s;
          if (s === 'live') {
            this.recorder?.start(Date.now());
            this.log(`Market stream live: ${symbol}`, 'ok');
            if (this.wasDisconnected) { this.wasDisconnected = false; this.checkGap(true); }
          }
          if (s === 'closed' || s === 'error') {
            this.wasDisconnected = true;
            this.recorder?.gap();
            if (d) this.log(`Market stream ${s} (${d})`, 'amber');
          }
          this.ui?.renderStatus();
        }
      });
      this.stream.start();
    }
    this.ui?.renderStatus();
  }

  private simTick() {
    if (this.replay.active || document.hidden) return;
    const tick = this.tick;
    const dir = Math.random() > 0.49 ? 1 : -1;
    const base = this.lastPrice || this.asset().price;
    const p = Math.max(tick * 10, roundTick(base + dir * tick * (Math.random() < 0.2 ? 2 : 1), tick));
    this.ingestTrade(p, +(0.4 + Math.random() * 5 * (Math.random() < 0.06 ? 4 : 1)).toFixed(2), dir > 0, Date.now());
    this.seedSimBook();
  }

  private seedSimBook() {
    const t = this.tick, mid = this.lastPrice;
    const bids = [], asks = [];
    // a couple of persistent "walls" so the SIM heatmap has structure
    const wallB = roundTick(Math.floor(mid / (t * 25)) * t * 25, t), wallA = roundTick(wallB + t * 25, t);
    for (let i = 1; i <= 40; i++) {
      const pb = roundTick(mid - i * t, t), pa = roundTick(mid + i * t, t);
      bids.push({ price: pb, size: +(4 + Math.random() * 20 + (pb === wallB ? 160 : 0) + (i % 7 === 0 ? 40 : 0)).toFixed(1) });
      asks.push({ price: pa, size: +(4 + Math.random() * 20 + (pa === wallA ? 160 : 0) + (i % 6 === 0 ? 40 : 0)).toFixed(1) });
    }
    this.book.setSynthetic(bids, asks);
  }

  private shouldRoll(bar: Bar, ts: number): boolean {
    const p = this.ws.barParam;
    switch (this.ws.barType) {
      case 'time': return Math.floor(ts / this.tfMs) > Math.floor(bar.ts / this.tfMs);
      case 'tick': return bar.ticks >= (parseInt(p, 10) || 50);
      case 'range': return bar.high - bar.low >= (parseInt(p, 10) || 10) * this.tick;
      case 'volume': return bar.vol >= (parseInt(p, 10) || 100);
    }
  }

  ingestTrade(price: number, size: number, isBuy: boolean, ts: number) {
    if (this.replay.active) return;
    const tick = this.tick;
    const p = roundTick(price, tick);
    this.lastPrice = p;
    let bar = this.bars[this.bars.length - 1];
    let rolled = false;
    if (!bar || this.shouldRoll(bar, ts)) {
      if (bar && this.ws.barType === 'time' && !this.isSim && Math.floor(ts / this.tfMs) - Math.floor(bar.ts / this.tfMs) > 1) this.checkGap(true);
      const barTs = this.ws.barType === 'time' ? Math.floor(ts / this.tfMs) * this.tfMs : ts;
      bar = createBar(p, barTs, tick, this.cvd, true);
      this.bars.push(bar);
      if (this.bars.length > 600) this.bars.shift();
      rolled = true;
      this.realBars++;
      if (this.chartNotice && this.bars.length > 2) this.chartNotice = '';
    }
    this.cvd = applyTrade(bar, p, size, isBuy, tick, this.cvd);
    const k = Math.round(p / tick);
    const sv = this.sessionVP.get(k);
    if (sv) { if (isBuy) sv.ask += size; else sv.bid += size; }
    else this.sessionVP.set(k, { price: p, bid: isBuy ? 0 : size, ask: isBuy ? size : 0 });

    this.tape.unshift({ ts, price: p, size, isBuy });
    if (this.tape.length > 80) this.tape.pop();
    if (this.ws.ind.showHeatmap && this.book.ready) {
      if (this.heatmap.sample(this.book.topBids(50), this.book.topAsks(50), ts)) this.chartDirty = true;
    }

    this.paper.onPrice(this.ws.symbol, p);
    this.live?.onPrice(this.ws.symbol, p);
    this.checkAlerts(p);

    if (rolled) {
      if (this.vp.isAtEnd(this.bars.length)) this.vp.scrollToEnd(this.bars.length);
      this.ar = fitAR3(this.bars);
      this.saveHistory();
    }
    if (this.vp.autoY) this.vp.fitY(this.bars, tick);
    this.chartDirty = true;
    this.uiDirty = true;
  }

  private checkAlerts(p: number) {
    for (const a of this.ws.alerts) {
      if (a.symbol !== this.ws.symbol || a.triggered) continue;
      if ((a.above && p >= a.price) || (!a.above && p <= a.price)) {
        a.triggered = true;
        this.chime(920, 0.14);
        this.ui.toast(`🔔 ${a.symbol} crossed ${a.price}`);
        this.log(`ALERT: ${a.symbol} crossed ${a.price}`, 'amber');
        if (this.ws.notify.priceAlerts) this.notify(`🔔 ${a.symbol} alert`, `${a.symbol} crossed ${a.price} (last ${p})`);
        this.save();
        this.uiDirty = true;
      }
    }
  }

  async selectAsset(symbol: string, category: Category, tf?: string) {
    if (this.replay.active) this.exitReplay();
    await this.saveHistory();
    this.ws.symbol = symbol;
    this.ws.category = category;
    if (tf) { this.ws.barType = 'time'; this.ws.barParam = tf; }
    this.selectedDrawingId = null;
    this.save();
    await this.loadChart();
    this.connectFeed();
    this.ui.renderAll();
  }

  async setBarType(type: Workspace['barType'], param?: string) {
    if (this.replay.active) this.exitReplay();
    await this.saveHistory();
    this.ws.barType = type;
    const opts = BAR_PARAMS[type];
    this.ws.barParam = param && opts.includes(param) ? param : opts.includes(this.ws.barParam) ? this.ws.barParam : opts[0];
    this.save();
    await this.loadChart();
    this.ui.renderAll();
  }

  // =====================================================================
  // trading
  // =====================================================================
  mgmt(): TradeMgmt {
    const m = this.ws.manage;
    return { tp1R: m.tp1On ? m.tp1R : null, tp1Pct: m.tp1Pct, beAfterTp1: m.beAfterTp1, trailR: m.trailOn ? m.trailR : null, trailActR: m.trailActR };
  }

  /** Stop distance in price units for the selected stop mode. */
  stopDistance(side: Side = 'long'): { dist: number; source: string } {
    const s = this.ws.sizer;
    const tick = this.tick;
    if (s.slMode === 'ticks') return { dist: s.slValue * tick, source: `${s.slValue} ticks` };
    if (s.slMode === 'pct') return { dist: (this.lastPrice * s.slValue) / 100, source: `${s.slValue}%` };
    const atr = this.bars.length > 15 ? this.smc().atr[this.bars.length - 1] : 0;
    if (s.slMode === 'structure' && atr > 0) {
      const st = structureStop(this.smc(), side, this.lastPrice, atr);
      if (st) return { dist: st.dist, source: st.source };
      return { dist: atr * 1.5, source: 'no structure → 1.5 ATR' };
    }
    return atr > 0 ? { dist: atr * s.slValue, source: `${s.slValue} × ATR` } : { dist: this.lastPrice * 0.005, source: '0.5% (ATR warming up)' };
  }

  sizer(side: Side = 'long', slDistOverride?: number, refPrice?: number): SizerResult {
    const a = this.asset();
    const s = this.ws.sizer;
    return computeSize({
      equity: this.broker.equity((sym) => (sym === this.ws.symbol ? this.lastPrice : undefined)) || 0,
      riskPct: s.riskPct, slDist: slDistOverride ?? this.stopDistance(side).dist, maxLev: s.maxLev, rr: s.rr, tick: a.tick,
      lastPrice: refPrice ?? this.lastPrice, manualQty: s.manualQty ? s.manualQtyValue : null, qtyStep: a.qtyStep, minQty: a.minQty, maxQty: a.maxMktQty
    });
  }

  guard() { return guardState(this.ws.guard, this.journal, this.execMode); }

  private async preTrade(desc: string, side: Side, slDist?: number, refPrice?: number): Promise<OrderRequest | null> {
    const g = this.guard();
    if (g.locked) {
      this.ui.toast(`🛡 ${g.reason}`);
      this.log(`Blocked by guardrail: ${g.reason}`, 'err');
      this.chime(240, 0.18);
      return null;
    }
    const sz = this.sizer(side, slDist, refPrice);
    if (!sz.ok) { this.ui.toast(sz.reason ?? 'Invalid size'); return null; }
    if (this.execMode === 'live') {
      if (this.liveStatus !== 'authed') { this.ui.toast('Live account not connected'); return null; }
      if (this.ws.category !== 'linear') { this.ui.toast('Live trading supports USDT perpetuals only'); return null; }
      if (this.ws.confirmLiveOrders && !this.liveArmed) {
        const ok = await this.ui.confirm('Send LIVE order?', `${desc}<br/>Qty <b>${sz.qty}</b> · risk ≈ <b>$${sz.riskUsd.toFixed(2)}</b><br/>SL/TP${this.ws.manage.tp1On ? ', TP1' : ''}${this.ws.manage.trailOn ? ', trailing stop' : ''} will be placed on Bybit.`, 'Send order');
        if (!ok) return null;
      }
    }
    return { symbol: this.ws.symbol, side, qty: sz.qty, slDist: sz.slDist, tpDist: sz.tpDist, riskUsd: sz.riskUsd, setupTag: this.ws.sizer.setupTag, refPrice: refPrice ?? this.lastPrice, mgmt: this.mgmt() };
  }

  async marketOrder(side: Side) {
    const req = await this.preTrade(`MARKET ${side.toUpperCase()} ${this.ws.symbol}`, side);
    if (req) await this.broker.market({ ...req, refPrice: this.lastPrice });
  }

  async limitOrder(side: Side, price: number) {
    const p = roundTick(price, this.tick);
    const req = await this.preTrade(`LIMIT ${side.toUpperCase()} ${this.ws.symbol} @ ${p}`, side, undefined, p);
    if (req) await this.broker.limit(req, p);
  }

  /** Place the drag-to-place ticket as a limit at its entry or a market order now. */
  async placeTicket(kind: 'limit' | 'market') {
    const t = this.ticket;
    if (!t) return;
    const ref = kind === 'market' ? this.lastPrice : t.entry;
    const wrongSide = t.side === 'long' ? t.sl >= ref : t.sl <= ref;
    if (wrongSide) { this.ui.toast('Stop is on the wrong side of the entry price'); return; }
    const req = await this.preTrade(`${kind.toUpperCase()} ${t.side.toUpperCase()} ${this.ws.symbol}${kind === 'limit' ? ` @ ${t.entry}` : ''} · SL ${t.sl} · TP ${t.tp}`, t.side, Math.abs(ref - t.sl), ref);
    if (!req) return;
    const full = { ...req, sl: t.sl, tp: t.tp };
    const ok = kind === 'market' ? await this.broker.market(full) : await this.broker.limit(full, t.entry);
    if (ok) { this.ticket = null; this.ui.renderTicket(); this.chartDirty = true; }
  }

  async flatten() { await this.broker.flatten(this.ws.symbol, this.lastPrice); }

  async breakEven() {
    const ps = this.positionsHere();
    if (!ps.length) { this.ui.toast('No open position'); return; }
    for (const p of ps) if (await this.broker.setStops(p.symbol, p.side, p.entry, p.tp)) this.ui.toast(`SL → break-even ${p.entry}`);
  }

  async setStops(side: Side, sl: number | null, tp: number | null) {
    const p = this.broker.positions.get(posKey(this.ws.symbol, side));
    if (!p) return;
    const tick = this.tick;
    await this.broker.setStops(p.symbol, side, sl === null ? null : roundTick(sl, tick), tp === null ? null : roundTick(tp, tick));
  }

  async cancelOrder(id: string) { await this.broker.cancel(id); }
  async amendOrder(id: string, price: number) { await this.broker.amend(id, roundTick(price, this.tick)); }

  async armLive() {
    if (this.liveArmed) { this.liveArmedUntil = 0; this.ui.renderStatus(); return; }
    const ok = await this.ui.confirm('Arm one-click LIVE trading?', 'For the next <b>15 minutes</b>, hotkeys and buttons send real Bybit orders <b>without confirmation</b>.', 'Arm for 15 min');
    if (!ok) return;
    this.liveArmedUntil = Date.now() + 15 * 60_000;
    this.log('Live one-click trading ARMED for 15 minutes', 'amber');
    this.ui.renderStatus();
  }

  overrideGuard() {
    this.ws.guard.overrideDay = localDayKey(Date.now());
    this.save();
    this.log('Daily guardrail overridden for today', 'amber');
    this.uiDirty = true;
  }

  async setExecution(feedEnv: Workspace['feedEnv'], execMode: 'paper' | 'live') {
    const feedChanged = feedEnv !== this.ws.feedEnv;
    this.ws.feedEnv = feedEnv;
    this.ws.execMode = execMode;
    this.applyPositionMode();
    if (execMode === 'live' && this.live) await this.live.connect();
    else if (this.live && this.live.status !== 'offline') await this.live.disconnect();
    this.liveArmedUntil = 0;
    if (feedChanged) {
      await this.loadChart();
      this.connectFeed();
      if (!this.isSim) this.refreshMarketMeta();
      this.rebuildMinis();
      this.runScan();
    }
    this.ui.renderAll();
  }

  // =====================================================================
  // replay
  // =====================================================================
  startReplay() {
    if (this.bars.length < 30) { this.ui.toast('Need at least 30 bars for replay'); return; }
    this.replay.full = this.bars.slice();
    this.replay.idx = Math.max(20, Math.floor(this.replay.full.length * 0.55));
    this.replay.active = true;
    this.replay.playing = false;
    this.replayBroker.resetAccount(100_000);
    this.bars = this.replay.full.slice(0, this.replay.idx);
    const last = this.bars[this.bars.length - 1];
    this.lastPrice = last.close;
    this.cvd = last.cvdClose;
    this.rebuildSessionVP();
    this.smcCache = null;
    this.vp.scrollToEnd(this.bars.length);
    this.vp.fitY(this.bars, this.tick);
    this.ar = fitAR3(this.bars);
    this.chartDirty = this.uiDirty = true;
    this.log(`Replay started at bar ${this.replay.idx}/${this.replay.full.length} (separate replay account)`, 'cyan');
    this.ui.renderAll();
  }

  stepReplay() {
    const r = this.replay;
    if (!r.active) return;
    if (r.idx >= r.full.length) { r.playing = false; this.ui.toast('Replay finished'); this.ui.renderStatus(); return; }
    const b = r.full[r.idx++];
    this.bars.push(b);
    b.levels.forEach((lv, k) => {
      const sv = this.sessionVP.get(k);
      if (sv) { sv.bid += lv.bid; sv.ask += lv.ask; } else this.sessionVP.set(k, { ...lv });
    });
    this.cvd = b.cvdClose;
    const path = b.close >= b.open ? [b.open, b.low, b.high, b.close] : [b.open, b.high, b.low, b.close];
    for (const px of path) { this.lastPrice = px; this.replayBroker.onPrice(this.ws.symbol, px); }
    if (this.vp.isAtEnd(this.bars.length)) this.vp.scrollToEnd(this.bars.length);
    if (this.vp.autoY) this.vp.fitY(this.bars, this.tick);
    this.ar = fitAR3(this.bars);
    this.chartDirty = this.uiDirty = true;
    this.ui.renderStatus();
  }

  exitReplay() {
    if (!this.replay.active) return;
    this.bars = this.replay.full.slice();
    this.replay = { ...this.replay, active: false, playing: false, full: [] };
    const last = this.bars[this.bars.length - 1];
    if (last) { this.lastPrice = last.close; this.cvd = last.cvdClose; }
    this.rebuildSessionVP();
    this.smcCache = null;
    this.vp.scrollToEnd(this.bars.length);
    this.vp.fitY(this.bars, this.tick);
    this.ar = fitAR3(this.bars);
    this.chartDirty = this.uiDirty = true;
    this.ui.renderAll();
  }

  // =====================================================================
  // mini charts (multi-chart layouts)
  // =====================================================================
  rebuildMinis() {
    for (const m of this.minis) m.stop();
    const phone = document.documentElement.classList.contains('mobile');
    const n = phone ? 0 : this.ws.layout.mode === '4' ? 3 : this.ws.layout.mode === '2' ? 1 : 0;
    this.minis = this.ws.layout.minis.slice(0, n).map((cfg) => new MiniChart({ ...cfg }, { asset: (s, c) => this.asset(s, c), isSim: () => this.isSim }));
    this.ui?.renderLayout();
    for (const m of this.minis) m.load();
  }

  setMini(i: number, cfg: Partial<{ symbol: string; category: Category; tf: string }>) {
    const c = { ...this.ws.layout.minis[i], ...cfg };
    this.ws.layout.minis[i] = c;
    this.save();
    const m = this.minis[i];
    if (m) { m.cfg = { ...c }; m.load(); }
    this.ui.renderLayout();
  }

  /** Swap a mini chart with the main chart. */
  async promoteMini(i: number) {
    const m = this.ws.layout.minis[i];
    if (!m) return;
    const old = { symbol: this.ws.symbol, category: this.ws.category, tf: this.ws.barType === 'time' ? this.ws.barParam : '5m' };
    this.ws.layout.minis[i] = old;
    this.save();
    await this.selectAsset(m.symbol, m.category, m.tf);
    const mc = this.minis[i];
    if (mc) { mc.cfg = { ...old }; mc.load(); }
    this.ui.renderLayout();
  }

  // =====================================================================
  // scanner & backtest
  // =====================================================================
  private setupWorker() {
    try {
      this.worker = new Worker(new URL('../engine/scanner.worker.ts', import.meta.url), { type: 'module' });
    } catch (err) {
      this.log(`Scanner worker unavailable: ${(err as Error).message}`, 'err');
    }
    this.scheduleAutoScan();
  }

  scheduleAutoScan() {
    window.clearInterval(this.scanTimer);
    if (!this.ws.scanner.auto) return;
    this.scanTimer = window.setInterval(() => {
      if (document.hidden || this.scan.running) return;
      const tf = TF_MS[this.ws.scanner.tf] ?? 300_000;
      if (Math.floor(Date.now() / tf) > Math.floor(this.scan.lastRun / tf)) this.runScan();
    }, 10_000);
  }

  private async universe(): Promise<string[]> {
    const u = this.ws.scanner.universe;
    if (this.isSim || u === 'majors') return MAJORS.slice();
    try {
      const rows = await fetchTickerInfo('linear');
      return rows.filter((r) => r.symbol.endsWith('USDT')).sort((a, b) => b.turnover24h - a.turnover24h).slice(0, u === 'top60' ? 60 : 30).map((r) => r.symbol);
    } catch { return MAJORS.slice(); }
  }

  /** Load closed bars (+ optional HTF bars, funding, OI) for each symbol. */
  private async loadScanItems(symbols: string[], tf: string, limit: number, onProgress: (pct: number) => void): Promise<{ items: ScanItem[]; failed: string[] }> {
    const tfMs = TF_MS[tf] ?? 300_000;
    const htf = this.ws.scanner.htf !== 'off' ? this.ws.scanner.htf : null;
    const htfMs = htf ? TF_MS[htf] : 0;
    const sim = this.isSim;
    const failed: string[] = [];
    let tickers = new Map<string, TickerInfo>();
    if (!sim) { try { tickers = new Map((await fetchTickerInfo('linear')).map((t) => [t.symbol, t])); } catch { /* optional */ } }
    let done = 0;
    const strip = (b: Bar) => ({ ts: b.ts, open: b.open, high: b.high, low: b.low, close: b.close, vol: b.vol, delta: b.delta, deltaReal: b.deltaReal });
    const items = await mapLimit(symbols, 4, async (sym) => {
      let out: ScanItem | null = null;
      try {
        const a = this.asset(sym, 'linear');
        if (sim) {
          const bucket = Math.floor(Date.now() / tfMs);
          const g = generateSyntheticBars(a.price, a.tick, tfMs, limit + 1, seededRandom(hashSeed(`${sym}|${tf}|${bucket}`)));
          out = { symbol: sym, bars: g.bars.slice(0, -1).map(strip), source: 'sim' };
          if (htf) {
            const h = generateSyntheticBars(a.price, a.tick, htfMs, 151, seededRandom(hashSeed(`${sym}|${htf}|${Math.floor(Date.now() / htfMs)}`)));
            out.htfBars = h.bars.slice(0, -1).map(strip);
          }
        } else {
          const rows = await fetchKlines(sym, 'linear', BYBIT_INTERVAL[tf] ?? '5', limit);
          const { bars } = klinesToBars(rows, a.tick, tfMs, { dropForming: true });
          out = { symbol: sym, bars: bars.map(strip), source: 'live', funding: tickers.get(sym)?.fundingRate ?? null };
          if (htf) {
            const hr = await fetchKlines(sym, 'linear', BYBIT_INTERVAL[htf], Math.min(1000, Math.ceil((limit * tfMs) / htfMs) + 150));
            out.htfBars = klinesToBars(hr, a.tick, htfMs, { dropForming: true }).bars.map(strip);
          }
          try {
            const oi = await fetchOpenInterest(sym, tf, 13);
            if (oi.length >= 2 && oi[0].oi > 0) out.oiChgPct = ((oi[oi.length - 1].oi - oi[0].oi) / oi[0].oi) * 100;
          } catch { /* OI optional */ }
        }
      } catch {
        failed.push(sym);
      }
      onProgress(Math.round((++done / symbols.length) * 100));
      return out;
    });
    return { items: items.filter((x): x is ScanItem => !!x), failed };
  }

  private workerCall<T>(msg: any, onProgress?: (p: any) => void): Promise<T> {
    return new Promise<T>((resolve) => {
      const w = this.worker!;
      const onMsg = (ev: MessageEvent) => {
        if (ev.data?.id !== msg.id) return;
        if (ev.data.progress !== undefined && !ev.data.done && !ev.data.results) { onProgress?.(ev.data); return; }
        w.removeEventListener('message', onMsg);
        resolve(ev.data as T);
      };
      w.addEventListener('message', onMsg);
      w.postMessage(msg);
    });
  }

  async runScan() {
    if (this.scan.running || !this.worker) return;
    this.scan.running = true;
    this.scan.progress = 0;
    this.ui.renderScanner();
    const tf = this.ws.scanner.tf;
    const symbols = await this.universe();
    const { items, failed } = await this.loadScanItems(symbols, tf, 200, (p) => { this.scan.progress = p; this.ui.renderScanner(); });
    const htfTf = this.ws.scanner.htf !== 'off' ? this.ws.scanner.htf : undefined;
    const res = await this.workerCall<{ results: ScanResult[] }>({ type: 'scan', id: ++this.jobId, tf, htfTf, items });
    const results = res.results.sort((a, b) => b.score - a.score);
    const fresh = results.filter((r) => r.score >= Math.max(HIT_THRESHOLD, this.ws.notify.scanMinScore) && !this.scan.seen.has(`${r.symbol}|${r.tf}|${r.barTs}`));
    const firstRun = this.scan.lastRun === 0;
    for (const r of results) this.scan.seen.add(`${r.symbol}|${r.tf}|${r.barTs}`);
    this.scan = { ...this.scan, running: false, results, failed, lastRun: Date.now(), source: this.isSim ? 'SIM (synthetic)' : 'Bybit live' };
    if (fresh.length && !firstRun) {
      const top = fresh[0];
      const line = `${top.symbol} ${top.tf} ${top.dir?.toUpperCase() ?? ''} score ${top.score}: ${top.signals.map((s) => s.label).join(', ')}`;
      if (this.ws.scanner.chime) this.chime(880, 0.1);
      this.log(`SCAN HIT ${line}`, top.dir === 'bear' ? 'err' : 'ok');
      if (this.ws.notify.scanHits) this.notify(`🔍 ${fresh.length} new scanner hit${fresh.length > 1 ? 's' : ''}`, fresh.slice(0, 5).map((r) => `${r.symbol} ${r.dir?.toUpperCase() ?? ''} ${r.score}`).join('\n') + `\n${line}`);
    }
    if (failed.length) this.log(`Scanner: ${failed.length} symbol(s) failed to load and were skipped: ${failed.join(', ')}`, 'amber');
    this.ui.renderScanner();
  }

  async runBacktest() {
    if (this.backtest.running || !this.worker) return;
    const tf = this.ws.scanner.tf;
    const htf = this.ws.scanner.htf !== 'off' ? this.ws.scanner.htf : undefined;
    this.backtest = { ...this.backtest, running: true, progress: 0, stats: [], tf, htf: htf ?? '', source: this.isSim ? 'SIM (synthetic)' : 'Bybit live' };
    this.ui.renderBacktest();
    const symbols = await this.universe();
    const { items, failed } = await this.loadScanItems(symbols, tf, 1000, (p) => { this.backtest.progress = Math.round(p * 0.3); this.ui.renderBacktest(); });
    const res = await this.workerCall<{ stats: BtStats[]; bars: number; symbols: number }>(
      { type: 'backtest', id: ++this.jobId, tf, tfMs: TF_MS[tf], htfTf: htf, htfTfMs: htf ? TF_MS[htf] : undefined, minScore: Math.max(HIT_THRESHOLD, this.ws.scanner.minScore), items },
      (p) => { this.backtest.progress = 30 + Math.round(p.progress * 0.7); this.ui.renderBacktest(); }
    );
    this.backtest = { ...this.backtest, running: false, progress: 100, stats: res.stats, symbols: res.symbols, bars: res.bars, ranAt: Date.now() };
    if (failed.length) this.log(`Backtest skipped ${failed.length} symbol(s): ${failed.join(', ')}`, 'amber');
    this.log(`Backtest finished: ${res.symbols} symbols, ${res.bars} bars, ${tf}${htf ? ` with ${htf} filter` : ''}`, 'ok');
    this.ui.renderBacktest();
  }

  // =====================================================================
  // drawings & alerts
  // =====================================================================
  addDrawing(d: Drawing) { this.drawings.push(d); this.save(); this.chartDirty = true; }
  deleteDrawing(id: string) {
    const arr = this.drawings;
    const i = arr.findIndex((d) => d.id === id);
    if (i >= 0) arr.splice(i, 1);
    if (this.selectedDrawingId === id) this.selectedDrawingId = null;
    this.save();
    this.chartDirty = true;
  }
  addAlert(price: number) {
    const p = roundTick(price, this.tick);
    this.ws.alerts.unshift({ id: uid('al'), symbol: this.ws.symbol, price: p, above: p >= this.lastPrice, triggered: false });
    this.save();
    this.ui.toast(`🔔 Alert set @ ${p}`);
    this.uiDirty = this.chartDirty = true;
  }

  // =====================================================================
  // main loop
  // =====================================================================
  private loop(now: number) {
    if (this.replay.active && this.replay.playing && now - this.replay.lastStep > this.replay.speedMs) {
      this.replay.lastStep = now;
      this.stepReplay();
    }
    if (this.chartDirty) { this.chartDirty = false; this.renderChart?.(); }
    this.renderMinis?.();
    if (this.uiDirty && now - this.lastUi > 125) {
      this.uiDirty = false;
      this.lastUi = now;
      this.ui.renderAccount();
      this.ui.renderDom();
      this.ui.renderTape();
      if (this.ticket) this.ui.renderTicket();
    }
    if (this.liveArmedUntil && !this.liveArmed) { this.liveArmedUntil = 0; this.log('Live one-click arming expired', 'dim'); this.ui.renderStatus(); }
    requestAnimationFrame((t) => this.loop(t));
  }

  /** set by main.ts */
  renderChart?: () => void;
  renderMinis?: () => void;

  zoomBars(factor: number, anchorX: number) {
    const before = this.vp.xToBar(anchorX);
    this.vp.barW = clamp(this.vp.barW * factor, 4, 140);
    this.vp.rightBarIdx = before + (this.vp.plotW - anchorX) / this.vp.barW;
    if (this.vp.autoY) this.vp.fitY(this.bars, this.tick);
    this.chartDirty = true;
  }

  get bridgeAvailable() { return !!bridge; }
  get noMgmt() { return NO_MGMT; }
}

export function seededRandom(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
