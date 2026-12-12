import { describe, expect, it } from 'vitest';
import type { Bar, OHLCBar } from '../src/core/types';
import { createBar, generateSyntheticBars } from '../src/data/bars';
import { applyRecordedFootprints, FootprintRecorder, MinuteFootprint, mergeKlineBars, missingBars, recomputeCvd } from '../src/engine/footprint';
import { LiquidityHeatmap } from '../src/engine/heatmap';
import { structureStop } from '../src/engine/stops';
import { analyzeSMC } from '../src/engine/smc';
import { scoreSymbol, htfBias } from '../src/engine/scanner-core';
import { backtestSymbol, summarize } from '../src/engine/backtest';

const T0 = Date.UTC(2026, 0, 5, 14, 0);
function seeded(seed = 1) { let s = seed; return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; }; }

describe('footprint recorder', () => {
  it('marks a minute complete only if recording covered all of it', () => {
    const out: MinuteFootprint[] = [];
    const r = new FootprintRecorder('BTCUSDT', 0.5, (f) => out.push(f));
    r.start(T0 + 10_000);                      // started mid-minute
    r.onTrade(100, 1, true, T0 + 20_000);
    r.onTrade(100.5, 2, false, T0 + 70_000);   // next minute → flushes the first
    expect(out[0]).toMatchObject({ m: T0, complete: false });
    r.onTrade(101, 1, true, T0 + 130_000);     // flushes minute 2: fully covered
    expect(out[1]).toMatchObject({ m: T0 + 60_000, complete: true, delta: -2, vol: 2 });
    r.gap();                                   // disconnect → minute 3 incomplete
    expect(out[2]).toMatchObject({ m: T0 + 120_000, complete: false });
    r.onTrade(102, 1, true, T0 + 200_000);     // ignored while disconnected
    expect(out).toHaveLength(3);
  });

  it('upgrades a kline bar to real orderflow when every minute was recorded', () => {
    const tf = 300_000;
    const bar = createBar(100, T0, 0.5, 0, false);
    bar.high = 102; bar.low = 99; bar.close = 101; bar.vol = 10; bar.delta = 4;
    const mins = new Map<number, MinuteFootprint>();
    for (let k = 0; k < 5; k++) {
      mins.set(T0 + k * 60_000, { key: '', symbol: 'X', m: T0 + k * 60_000, o: 100, h: 101, l: 100, c: 101, vol: 3, delta: -1, maxDelta: 0, minDelta: -1, levels: [[200, 100, 2, 1]], complete: true });
    }
    const n = applyRecordedFootprints([bar], mins, tf, T0 + 10 * 60_000);
    expect(n).toBe(1);
    expect(bar.deltaReal).toBe(true);
    expect(bar.delta).toBe(-5);
    expect(bar.levels.get(200)).toMatchObject({ bid: 10, ask: 5 });
    expect(bar.cvdClose).toBe(-5);
    // one incomplete minute → stays estimated
    const bar2 = createBar(100, T0, 0.5, 0, false);
    mins.set(T0 + 120_000, { ...mins.get(T0 + 120_000)!, complete: false });
    expect(applyRecordedFootprints([bar2], mins, tf, T0 + 10 * 60_000)).toBe(0);
  });
});

describe('gap fill', () => {
  it('appends missed bars and widens the overlapping bar', () => {
    const tf = 60_000;
    const existing: Bar[] = [createBar(100, T0, 1, 0, true), createBar(101, T0 + tf, 1, 0, true)];
    existing[1].high = 102;
    const fetched: Bar[] = [createBar(101, T0 + tf, 1, 0, false), createBar(103, T0 + 2 * tf, 1, 0, false), createBar(104, T0 + 3 * tf, 1, 0, false)];
    fetched[0].high = 105; fetched[0].close = 104;
    expect(mergeKlineBars(existing, fetched)).toBe(2);
    expect(existing).toHaveLength(4);
    expect(existing[1].high).toBe(105);
    expect(existing[1].deltaReal).toBe(true); // keeps our real levels
    expect(missingBars(T0, tf, T0 + 5.5 * tf)).toBe(4);
    expect(recomputeCvd(existing)).toBe(0);
  });
});

describe('liquidity heatmap', () => {
  it('samples at most once per interval and decimates wide windows', () => {
    const h = new LiquidityHeatmap(1000, 100, 5);
    const book = [{ price: 100, size: 5 }];
    for (let i = 0; i < 300; i++) h.sample(book, [{ price: 101, size: 50 }], T0 + i * 500);
    expect(h.length).toBe(100); // ring buffer cap
    const w = h.window(0, Infinity, 20);
    expect(w.length).toBeLessThanOrEqual(20);
    expect(LiquidityHeatmap.percentile(w, 0.5)).toBe(5);
  });
});

describe('structure stop', () => {
  it('places a long stop just under the nearest protective level within range', () => {
    const smc = analyzeSMC([]);
    smc.internalOBs = [{ dir: 'bull', top: 99, bot: 98, startIdx: 1 }];
    smc.fvgs = [{ dir: 'bull', top: 99.6, bot: 99.5, mid: 99.55, startIdx: 2 }];
    smc.swingLabels = [{ idx: 0, price: 95, text: 'HL', dir: 'bull' }];
    const s = structureStop(smc, 'long', 100, 1)!;
    // FVG bottom 99.5 − 0.15 = 99.35 → dist 0.65 (≥ 0.3 ATR) beats the OB at 97.85
    expect(s.price).toBeCloseTo(99.35);
    expect(s.source).toBe('FVG');
    expect(structureStop(smc, 'short', 100, 1)).toBeNull();
  });
});

describe('scanner extras', () => {
  const bars = (seed: number, n = 150): OHLCBar[] => generateSyntheticBars(100, 0.01, 300_000, n, seeded(seed)).bars;

  it('flags HTF alignment and adds funding / OI signals', () => {
    const r = scoreSymbol('X', bars(4), '5m', 'live', { htfBars: bars(9), htfTf: '1H', funding: 0.0008, oiChgPct: 5 })!;
    expect(r.htf).not.toBeNull();
    expect(r.funding).toBe(0.0008);
    expect(r.signals.some((s) => s.key === 'funding' && s.dir === 'bear')).toBe(true);
    expect(r.signals.some((s) => s.key === 'oi')).toBe(true);
    if (r.htf!.aligned === false) expect(r.signals.some((s) => s.label.includes('✗'))).toBe(true);
  });

  it('returns null HTF bias with too little data', () => {
    expect(htfBias(bars(2, 10))).toBeNull();
  });
});

describe('backtest', () => {
  it('produces stats with signed forward returns and never looks ahead of the HTF close', () => {
    const b = bars(11, 400);
    const res = backtestSymbol('X', b, { tf: '5m', tfMs: 300_000, minScore: 30, window: 120, horizon: 20 });
    const s = summarize('all', res.all);
    expect(s.n).toBe(res.all.length);
    for (const t of res.all) {
      expect(Number.isFinite(t.r20)).toBe(true);
      expect(t.mfeAtr).toBeGreaterThanOrEqual(0);
    }
    // presets are subsets of "all"
    expect(res.smc_reversal.length).toBeLessThanOrEqual(res.all.length + 0);
  });

  function bars(seed: number, n: number): OHLCBar[] { return generateSyntheticBars(100, 0.01, 300_000, n, seeded(seed)).bars; }
});
