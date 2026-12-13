/** Algo-bot configuration and data types (shared by the bot runtime and the app's Bot tab). */
import type { Dir, JournalEntry, Side } from '../core/types';
import type { PresetId } from '../engine/scanner-core';

export type BotMode = 'paper' | 'demo' | 'live';
export type Tf = '1m' | '5m' | '15m' | '1H' | '4H';

export interface StopConfig { mode: 'structure' | 'atr' | 'pct'; value: number; }
export interface MgmtConfig { tp1R: number | null; tp1Pct: number; beAfterTp1: boolean; trailR: number | null; trailActR: number; }

interface StrategyBase {
  id: string;
  name: string;
  enabled: boolean;
  tf: Tf;
  side: 'both' | 'long' | 'short';
  stop: StopConfig;
  /** take-profit as a multiple of risk */
  rr: number;
  mgmt: MgmtConfig;
}

/** Scanner grade: trade A / A+ setups (optionally only some presets, optionally HTF-aligned). */
export interface ScannerStrategy extends StrategyBase {
  type: 'scanner';
  minScore: number;
  presets: PresetId[];
  htf: 'off' | '15m' | '1H' | '4H';
  htfAlignedOnly: boolean;
  minConfluence: number;
}

export type RuleCondition =
  | { kind: 'signal'; key: RuleSignal }
  | { kind: 'metric'; key: RuleMetric; op: '>' | '>=' | '<' | '<='; value: number }
  | { kind: 'trend'; key: 'above_ema' | 'below_ema'; len: number };

export type RuleSignal = 'sweep' | 'choch' | 'bos' | 'fvg' | 'ifvg' | 'ob' | 'discount_premium' | 'absorption' | 'bb_breakout' | 'squeeze' | 'funding' | 'oi' | 'htf_aligned';
export type RuleMetric = 'score' | 'rvol' | 'confluence' | 'rsi' | 'change_pct' | 'atr_pct';

/** Your own rules: every condition must be true. Direction comes from the setup's bias. */
export interface RulesStrategy extends StrategyBase {
  type: 'rules';
  conditions: RuleCondition[];
  htf: 'off' | '15m' | '1H' | '4H';
}

export interface ClassicStrategy extends StrategyBase {
  type: 'classic';
  algo: 'ema_cross' | 'donchian_breakout' | 'rsi_reversion';
  params: Record<string, number>;
}

export type StrategyConfig = ScannerStrategy | RulesStrategy | ClassicStrategy;

export interface RiskConfig {
  riskPctPerTrade: number;
  maxOpenPositions: number;
  maxDailyLossR: number;
  maxTradesPerDay: number;
  maxLeverage: number;
  cooldownMinutes: number;
  /** skip a signal if price already moved more than this many R in its favour */
  maxChaseR: number;
  sessions: ('ASIA' | 'LONDON' | 'NEW YORK' | 'OFF')[];
}

export interface GateRule { minTrades: number; minExpectancyR: number; maxDrawdownR: number; }

export interface BotConfig {
  version: 1;
  universe: 'majors' | 'top30' | 'top60' | string[];
  strategies: StrategyConfig[];
  risk: RiskConfig;
  gates: { paperToDemo: GateRule; demoToLive: GateRule };
  paperBalance: number;
  keys: { demo: { apiKey: string; apiSecret: string } | null; live: { apiKey: string; apiSecret: string } | null };
  telegram: { token: string; chatId: string } | null;
  api: { host: string; port: number; token: string };
}

export interface BotSignal {
  strategyId: string;
  symbol: string;
  side: Side;
  tf: Tf;
  barTs: number;
  ref: number;
  stop: number;
  target: number;
  score: number;
  reasons: string[];
}

export interface BotJournalEntry extends JournalEntry { strategyId: string; botMode: BotMode; }

export interface GateStatus {
  mode: BotMode;
  next: BotMode | null;
  eligible: boolean;
  trades: number;
  need: number;
  expectancyR: number;
  maxDrawdownR: number;
  winRate: number;
  reasons: string[];
}

export interface BotStatus {
  version: string;
  mode: BotMode;
  paused: boolean;
  pauseReason: string;
  startedAt: number;
  lastCycleAt: number;
  nextCycleAt: number;
  equity: number;
  today: { trades: number; netR: number };
  gate: GateStatus;
  positions: { symbol: string; side: Side; qty: number; entry: number; sl: number | null; tp: number | null; strategy: string; upnl: number; r: number | null }[];
  orders: number;
  recentSignals: (BotSignal & { at: number; action: string })[];
  logs: { ts: number; level: string; msg: string }[];
  exchange: string;
  dirBias?: Dir;
}
