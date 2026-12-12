import type { BarType, Category, ChartStyle, Drawing, FeedEnv, PriceAlert } from '../core/types';
import type { PresetId } from '../engine/scanner-core';

export type HotkeyAction = 'buy' | 'sell' | 'breakeven' | 'flatten' | 'longTool' | 'shortTool' | 'runScan' | 'replayStep' | 'replayPlay';
export const HOTKEY_LABELS: Record<HotkeyAction, string> = {
  buy: 'Market buy', sell: 'Market sell', breakeven: 'Stop → break-even', flatten: 'Flatten symbol',
  longTool: 'Long ticket tool', shortTool: 'Short ticket tool', runScan: 'Run scanner', replayStep: 'Replay: next bar', replayPlay: 'Replay: play/pause'
};

export interface Indicators {
  showHeatmap: boolean; showOI: boolean;
  showVP: boolean; showNPOC: boolean; showCVD: boolean; showAR: boolean; showVWAP: boolean; showBB: boolean;
  showFVG: boolean; fvgAutoThresh: boolean; showIFVG: boolean; fvgExtend: '1' | '3' | '6' | 'right';
  showSessionBoxes: boolean; showSessionHL: boolean; showSweeps: boolean;
  smcInternals: boolean; smcSwings: boolean; smcSwingLen: number; smcSwingLabels: boolean; smcStrongWeak: boolean;
  smcInternalOB: boolean; smcSwingOB: boolean; smcObMit: 'highlow' | 'close';
  smcEqHL: boolean; smcPDZones: boolean; smcPDHL: boolean; smcPWHL: boolean;
}

export interface Workspace {
  version: 11;
  symbol: string;
  category: Category;
  barType: BarType;
  barParam: string;
  chartStyle: ChartStyle;
  theme: 'deepcharts' | 'classic';
  feedEnv: FeedEnv;
  execMode: 'paper' | 'live';
  ind: Indicators;
  sizer: { riskPct: number; slMode: 'atr' | 'pct' | 'ticks' | 'structure'; slValue: number; maxLev: number; rr: number; setupTag: string; manualQty: boolean; manualQtyValue: number };
  manage: { tp1On: boolean; tp1R: number; tp1Pct: number; beAfterTp1: boolean; trailOn: boolean; trailR: number; trailActR: number };
  positionMode: 'oneway' | 'hedge';
  notify: { desktop: boolean; telegram: boolean; scanHits: boolean; scanMinScore: number; priceAlerts: boolean; trades: 'off' | 'live' | 'all' };
  layout: { mode: '1' | '2' | '4'; minis: { symbol: string; category: Category; tf: string }[]; rightWidth: number; cvdHeight: number };
  hotkeys: Record<HotkeyAction, string>;
  recordFootprints: boolean;
  guard: { enabled: boolean; maxLossR: number; maxTrades: number; overrideDay: string | null };
  hotkeysOn: boolean;
  confirmLiveOrders: boolean;
  autoSaveHistory: boolean;
  drawingsBySymbol: Record<string, Drawing[]>;
  alerts: PriceAlert[];
  watchlist: { symbol: string; category: Category }[];
  scanner: { preset: PresetId; tf: string; dir: 'all' | 'bull' | 'bear'; filter: 'all' | 'fvg' | 'ob' | 'sweep' | 'bos' | 'vol'; chime: boolean; auto: boolean; universe: 'majors' | 'top30' | 'top60'; minScore: number; htf: 'off' | '15m' | '1H' | '4H'; htfOnly: boolean };
  browserProxy: string;
}

export const SETUP_TAGS = ['iFVG + Sweep', 'SMC OB + BOS', 'FVG Tap', 'OTE + Abs', 'nPOC Fade', 'Manual'];

export const DEFAULT_WORKSPACE: Workspace = {
  version: 11,
  symbol: 'BTCUSDT',
  category: 'linear',
  barType: 'time',
  barParam: '5m',
  chartStyle: 'footprint',
  theme: 'deepcharts',
  feedEnv: 'sim',
  execMode: 'paper',
  ind: {
    showHeatmap: true, showOI: true,
    showVP: true, showNPOC: true, showCVD: true, showAR: true, showVWAP: true, showBB: false,
    showFVG: true, fvgAutoThresh: true, showIFVG: true, fvgExtend: '1',
    showSessionBoxes: true, showSessionHL: true, showSweeps: true,
    smcInternals: true, smcSwings: true, smcSwingLen: 20, smcSwingLabels: false, smcStrongWeak: true,
    smcInternalOB: true, smcSwingOB: false, smcObMit: 'highlow',
    smcEqHL: true, smcPDZones: false, smcPDHL: true, smcPWHL: false
  },
  sizer: { riskPct: 1, slMode: 'atr', slValue: 1.5, maxLev: 5, rr: 2, setupTag: 'iFVG + Sweep', manualQty: false, manualQtyValue: 0.5 },
  manage: { tp1On: false, tp1R: 1, tp1Pct: 50, beAfterTp1: true, trailOn: false, trailR: 1, trailActR: 1.5 },
  positionMode: 'oneway',
  notify: { desktop: true, telegram: false, scanHits: true, scanMinScore: 70, priceAlerts: true, trades: 'live' },
  layout: {
    mode: '1',
    minis: [{ symbol: 'ETHUSDT', category: 'linear', tf: '5m' }, { symbol: 'SOLUSDT', category: 'linear', tf: '5m' }, { symbol: 'BTCUSDT', category: 'linear', tf: '1H' }],
    rightWidth: 336, cvdHeight: 112
  },
  hotkeys: { buy: 'b', sell: 's', breakeven: 'e', flatten: 'f', longTool: 'l', shortTool: 'k', runScan: 'r', replayStep: '.', replayPlay: 'p' },
  recordFootprints: true,
  guard: { enabled: true, maxLossR: 2, maxTrades: 5, overrideDay: null },
  hotkeysOn: true,
  confirmLiveOrders: true,
  autoSaveHistory: true,
  drawingsBySymbol: {},
  alerts: [],
  watchlist: [
    { symbol: 'BTCUSDT', category: 'linear' }, { symbol: 'ETHUSDT', category: 'linear' }, { symbol: 'SOLUSDT', category: 'linear' },
    { symbol: 'XRPUSDT', category: 'linear' }, { symbol: 'DOGEUSDT', category: 'linear' }, { symbol: 'NQ_SIM', category: 'sim' }
  ],
  scanner: { preset: 'all', tf: '5m', dir: 'all', filter: 'all', chime: true, auto: false, universe: 'majors', minScore: 0, htf: 'off', htfOnly: false },
  browserProxy: ''
};

const KEY = 'deepflow_v10_workspace'; // kept so v10 settings carry over

export function loadWorkspace(): Workspace {
  const d = structuredClone(DEFAULT_WORKSPACE);
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return d;
    const p = JSON.parse(raw);
    return {
      ...d, ...p,
      ind: { ...d.ind, ...(p.ind || {}) },
      sizer: { ...d.sizer, ...(p.sizer || {}) },
      guard: { ...d.guard, ...(p.guard || {}) },
      scanner: { ...d.scanner, ...(p.scanner || {}) },
      manage: { ...d.manage, ...(p.manage || {}) },
      notify: { ...d.notify, ...(p.notify || {}) },
      layout: { ...d.layout, ...(p.layout || {}) },
      hotkeys: { ...d.hotkeys, ...(p.hotkeys || {}) },
      // never resume straight into live execution on startup
      execMode: 'paper',
      version: 11
    };
  } catch {
    return d;
  }
}

export function saveWorkspace(ws: Workspace): void {
  try { localStorage.setItem(KEY, JSON.stringify(ws)); } catch { /* quota */ }
}
