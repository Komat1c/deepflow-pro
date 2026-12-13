import type { BotConfig, StrategyConfig } from './types';

const MGMT_OFF = { tp1R: null, tp1Pct: 50, beAfterTp1: true, trailR: null, trailActR: 1 };

/** Starter strategies. Everything is editable in config.json or the app's Bot tab. */
export const DEFAULT_STRATEGIES: StrategyConfig[] = [
  {
    id: 'scanner-a', name: 'Scanner A/A+ (HTF aligned)', type: 'scanner', enabled: true, tf: '15m', side: 'both',
    minScore: 70, presets: ['all'], htf: '1H', htfAlignedOnly: true, minConfluence: 3,
    stop: { mode: 'structure', value: 1.5 }, rr: 2, mgmt: { tp1R: 1, tp1Pct: 50, beAfterTp1: true, trailR: null, trailActR: 1 }
  },
  {
    id: 'smc-reversal', name: 'SMC reversal preset', type: 'scanner', enabled: false, tf: '5m', side: 'both',
    minScore: 55, presets: ['smc_reversal'], htf: '1H', htfAlignedOnly: true, minConfluence: 2,
    stop: { mode: 'structure', value: 1.5 }, rr: 2, mgmt: { ...MGMT_OFF }
  },
  {
    id: 'my-rules', name: 'My rules: sweep + CHoCH + volume', type: 'rules', enabled: false, tf: '15m', side: 'both', htf: 'off',
    conditions: [
      { kind: 'signal', key: 'sweep' },
      { kind: 'signal', key: 'choch' },
      { kind: 'metric', key: 'rvol', op: '>=', value: 1.5 }
    ],
    stop: { mode: 'structure', value: 1.5 }, rr: 2, mgmt: { ...MGMT_OFF }
  },
  {
    id: 'ema-cross', name: 'EMA 20/50 cross (trend filter 200)', type: 'classic', algo: 'ema_cross', enabled: false, tf: '1H', side: 'both',
    params: { fast: 20, slow: 50, trend: 200 }, stop: { mode: 'atr', value: 2 }, rr: 2, mgmt: { tp1R: null, tp1Pct: 50, beAfterTp1: true, trailR: 1.5, trailActR: 1.5 }
  },
  {
    id: 'donchian', name: 'Donchian 20 breakout', type: 'classic', algo: 'donchian_breakout', enabled: false, tf: '4H', side: 'both',
    params: { len: 20 }, stop: { mode: 'atr', value: 2 }, rr: 3, mgmt: { tp1R: null, tp1Pct: 50, beAfterTp1: true, trailR: 2, trailActR: 2 }
  },
  {
    id: 'rsi-revert', name: 'RSI 14 reversion (with 200 EMA trend)', type: 'classic', algo: 'rsi_reversion', enabled: false, tf: '15m', side: 'both',
    params: { len: 14, lo: 30, hi: 70, trend: 200 }, stop: { mode: 'atr', value: 1.5 }, rr: 1.5, mgmt: { ...MGMT_OFF }
  }
];

export function defaultConfig(apiToken: string): BotConfig {
  return {
    version: 1,
    universe: 'majors',
    strategies: structuredClone(DEFAULT_STRATEGIES),
    risk: {
      riskPctPerTrade: 0.5,
      maxOpenPositions: 2,
      maxDailyLossR: 2,
      maxTradesPerDay: 6,
      maxLeverage: 5,
      cooldownMinutes: 60,
      maxChaseR: 0.5,
      sessions: ['ASIA', 'LONDON', 'NEW YORK', 'OFF']
    },
    gates: {
      paperToDemo: { minTrades: 20, minExpectancyR: 0.05, maxDrawdownR: 8 },
      demoToLive: { minTrades: 30, minExpectancyR: 0.05, maxDrawdownR: 8 }
    },
    paperBalance: 10_000,
    keys: { demo: null, live: null },
    telegram: null,
    api: { host: '127.0.0.1', port: 8790, token: apiToken }
  };
}

const num = (v: unknown, lo: number, hi: number, name: string, errs: string[]) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) errs.push(`${name} must be a number between ${lo} and ${hi}`);
};

/** Validate a (possibly user-edited) config. Returns a list of problems; empty = OK. */
export function validateConfig(c: BotConfig): string[] {
  const e: string[] = [];
  if (!c || c.version !== 1) return ['config.version must be 1'];
  const r = c.risk;
  num(r?.riskPctPerTrade, 0.01, 5, 'risk.riskPctPerTrade', e);
  num(r?.maxOpenPositions, 1, 20, 'risk.maxOpenPositions', e);
  num(r?.maxDailyLossR, 0.5, 50, 'risk.maxDailyLossR', e);
  num(r?.maxTradesPerDay, 1, 200, 'risk.maxTradesPerDay', e);
  num(r?.maxLeverage, 1, 50, 'risk.maxLeverage', e);
  num(r?.cooldownMinutes, 0, 10_080, 'risk.cooldownMinutes', e);
  num(r?.maxChaseR, 0, 5, 'risk.maxChaseR', e);
  if (!Array.isArray(c.strategies)) e.push('strategies must be a list');
  const ids = new Set<string>();
  for (const s of c.strategies ?? []) {
    if (!s.id || ids.has(s.id)) e.push(`strategy id "${s.id}" is missing or duplicated`);
    ids.add(s.id);
    if (!['1m', '5m', '15m', '1H', '4H'].includes(s.tf)) e.push(`${s.id}: tf must be 1m/5m/15m/1H/4H`);
    if (!['structure', 'atr', 'pct'].includes(s.stop?.mode)) e.push(`${s.id}: stop.mode must be structure/atr/pct`);
    num(s.stop?.value, 0.05, 20, `${s.id}: stop.value`, e);
    num(s.rr, 0.3, 20, `${s.id}: rr`, e);
    if (s.type === 'rules' && (!Array.isArray(s.conditions) || !s.conditions.length)) e.push(`${s.id}: add at least one rule condition`);
    if (s.type === 'classic' && !['ema_cross', 'donchian_breakout', 'rsi_reversion'].includes(s.algo)) e.push(`${s.id}: unknown classic algo`);
  }
  if (!Array.isArray(c.universe) && !['majors', 'top30', 'top60'].includes(c.universe)) e.push('universe must be majors/top30/top60 or a list of symbols');
  num(c.paperBalance, 100, 1e9, 'paperBalance', e);
  if (!c.api?.token || c.api.token.length < 16) e.push('api.token must be at least 16 characters');
  return e;
}
