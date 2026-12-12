/// <reference lib="webworker" />
import type { OHLCBar } from '../core/types';
import { backtestSymbol, BtTrade, PRESETS, summarize } from './backtest';
import type { PresetId } from './scanner-core';
import { scoreSymbol } from './scanner-core';

export interface ScanItem { symbol: string; bars: OHLCBar[]; source: 'live' | 'sim'; htfBars?: OHLCBar[]; funding?: number | null; oiChgPct?: number | null; }
export interface ScanJob { type: 'scan'; id: number; tf: string; htfTf?: string; items: ScanItem[]; }
export interface BacktestJob { type: 'backtest'; id: number; tf: string; tfMs: number; htfTf?: string; htfTfMs?: number; minScore: number; items: ScanItem[]; }

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

self.onmessage = (ev: MessageEvent<ScanJob | BacktestJob>) => {
  const job = ev.data;
  if (job.type === 'scan') {
    const results = [];
    for (const it of job.items) {
      const r = scoreSymbol(it.symbol, it.bars, job.tf, it.source, { htfBars: it.htfBars, htfTf: job.htfTf, funding: it.funding, oiChgPct: it.oiChgPct });
      if (r) results.push(r);
    }
    post({ id: job.id, results });
    return;
  }
  const all = Object.fromEntries(PRESETS.map((p) => [p, [] as BtTrade[]])) as Record<PresetId, BtTrade[]>;
  job.items.forEach((it, k) => {
    const res = backtestSymbol(it.symbol, it.bars, {
      tf: job.tf, tfMs: job.tfMs, minScore: job.minScore, window: 200, horizon: 20,
      htfBars: it.htfBars, htfTf: job.htfTf, htfTfMs: job.htfTfMs
    });
    for (const p of PRESETS) all[p].push(...res[p]);
    post({ id: job.id, progress: Math.round(((k + 1) / job.items.length) * 100), symbol: it.symbol });
  });
  post({ id: job.id, done: true, stats: PRESETS.map((p) => summarize(p, all[p])), bars: job.items.reduce((s, i) => s + i.bars.length, 0), symbols: job.items.length });
};
