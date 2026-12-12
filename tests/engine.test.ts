import { describe, expect, it } from 'vitest';
import type { OHLCBar } from '../src/core/types';
import { bollingerAt, rvol, valueArea, wilderATR } from '../src/engine/indicators';
import { OrderBook } from '../src/engine/orderbook';
import { analyzeSMC, classifySession } from '../src/engine/smc';
import { scoreSymbol } from '../src/engine/scanner-core';
import { klinesToBars, generateSyntheticBars } from '../src/data/bars';
import { fitAR3 } from '../src/engine/ar';

const bar = (i: number, o: number, h: number, l: number, c: number, v = 10, delta = 0, deltaReal = false): OHLCBar =>
  ({ ts: Date.UTC(2026, 0, 5, 14, 0) + i * 300_000, open: o, high: h, low: l, close: c, vol: v, delta, deltaReal });

function seeded(seed = 42) {
  let s = seed;
  return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
}

describe('indicators', () => {
  it('Wilder ATR matches a hand calculation', () => {
    // constant range 2, no gaps → ATR converges to exactly 2
    const bars = Array.from({ length: 30 }, (_, i) => bar(i, 100, 101, 99, 100));
    const atr = wilderATR(bars, 14);
    expect(atr[0]).toBeCloseTo(2);
    expect(atr[29]).toBeCloseTo(2);
    // a single TR spike of 16 after warm-up moves ATR by (16-2)/14 = 1
    bars.push(bar(30, 100, 108, 92, 100));
    expect(wilderATR(bars, 14)[30]).toBeCloseTo(3);
  });

  it('RVOL compares to the previous N bars only', () => {
    const bars = Array.from({ length: 21 }, (_, i) => bar(i, 1, 1, 1, 1, i === 20 ? 30 : 10));
    expect(rvol(bars, 20, 20)).toBeCloseTo(3);
  });

  it('Bollinger returns null during warm-up', () => {
    const bars = Array.from({ length: 10 }, (_, i) => bar(i, 1, 1, 1, 1));
    expect(bollingerAt(bars, 9, 20)).toBeNull();
  });

  it('value area contains ~70% of volume around the POC', () => {
    const levels = [10, 20, 50, 20, 10].map((v, i) => ({ price: 100 + i, bid: v / 2, ask: v / 2 }));
    const va = valueArea(levels)!;
    expect(va.poc).toBe(102);
    expect(va.val).toBe(101);
    expect(va.vah).toBe(103);
  });
});

describe('order book', () => {
  it('applies snapshot then deltas, deleting zero-size levels', () => {
    const ob = new OrderBook();
    ob.apply({ type: 'snapshot', data: { b: [['100', '5'], ['99', '3']], a: [['101', '4'], ['102', '6']], u: 10 } });
    ob.apply({ type: 'delta', data: { b: [['100', '0'], ['98', '7']], a: [['101', '9']], u: 11 } });
    expect(ob.topBids(5)).toEqual([{ price: 99, size: 3 }, { price: 98, size: 7 }]);
    expect(ob.topAsks(5)).toEqual([{ price: 101, size: 9 }, { price: 102, size: 6 }]);
  });

  it('ignores deltas before the first snapshot', () => {
    const ob = new OrderBook();
    ob.apply({ type: 'delta', data: { b: [['100', '5']], a: [], u: 3 } });
    expect(ob.topBids(5)).toEqual([]);
  });
});

describe('klines → bars', () => {
  const tf = 300_000;
  const now = Date.UTC(2026, 0, 5, 12, 7);
  // newest first, as Bybit returns them; the 12:05 candle is still forming at 12:07
  const rows = [
    [String(Date.UTC(2026, 0, 5, 12, 5)), '101', '102', '100', '101.5', '50'],
    [String(Date.UTC(2026, 0, 5, 12, 0)), '100', '101', '99', '101', '40']
  ];

  it('drops the forming candle when asked', () => {
    expect(klinesToBars(rows, 0.5, tf, { dropForming: true, now }).bars).toHaveLength(1);
    expect(klinesToBars(rows, 0.5, tf, { dropForming: false, now }).bars).toHaveLength(2);
  });

  it('marks kline delta as estimated', () => {
    const { bars } = klinesToBars(rows, 0.5, tf, { dropForming: false, now });
    expect(bars.every((b) => b.deltaReal === false)).toBe(true);
  });
});

describe('SMC', () => {
  it('classifies sessions in UTC', () => {
    expect(classifySession(Date.UTC(2026, 0, 5, 3))).toBe('ASIA');
    expect(classifySession(Date.UTC(2026, 0, 5, 9))).toBe('LONDON');
    expect(classifySession(Date.UTC(2026, 0, 5, 15))).toBe('NEW YORK');
    expect(classifySession(Date.UTC(2026, 0, 5, 22))).toBe('OFF');
  });

  it('detects a bullish FVG', () => {
    const bars = [
      ...Array.from({ length: 10 }, (_, i) => bar(i, 100, 100.5, 99.5, 100)),
      bar(10, 100, 101, 99.8, 100.9),
      bar(11, 101, 106, 100.9, 105.8), // impulse
      bar(12, 105.8, 107, 103, 106.5)  // low 103 > high[10] 101 → gap 101..103
    ];
    const r = analyzeSMC(bars, { swingLen: 5, internalLen: 3, eqLen: 3, eqThresholdAtr: 0.1, obMitigation: 'highlow', fvgAutoThreshold: false });
    // bar 11 also leaves a small 100.5..100.9 gap vs bar 9; the impulse gap is the newest one
    const g = r.fvgs.filter((z) => z.dir === 'bull').at(-1);
    expect(g).toBeDefined();
    expect(g!.bot).toBe(101);
    expect(g!.top).toBe(103);
  });

  it('never reports absorption on estimated (kline) delta', () => {
    const bars = Array.from({ length: 40 }, (_, i) => bar(i, 100, 101, 99, 100, 10, 0, false));
    bars.push(bar(40, 100, 101, 95, 100.9, 60, -40, false)); // would be bullish absorption if delta were real
    expect(analyzeSMC(bars).absorption).toBeNull();
    bars[40] = bar(40, 100, 101, 95, 100.9, 60, -40, true);
    expect(analyzeSMC(bars).absorption).toBe('bull');
  });

  it('runs on a long random walk without throwing', () => {
    const { bars } = generateSyntheticBars(100, 0.01, 300_000, 400, seeded(7));
    const r = analyzeSMC(bars);
    expect(r.atr).toHaveLength(400);
    expect(r.structures.length).toBeGreaterThan(0);
  });
});

describe('scanner scoring', () => {
  it('gives a flat market a score of 0 (no baseline points)', () => {
    const bars = Array.from({ length: 80 }, (_, i) => bar(i, 100, 100, 100, 100, 10));
    const r = scoreSymbol('FLATUSDT', bars, '5m', 'sim')!;
    expect(r.score).toBe(0);
    expect(r.dir).toBeNull();
    expect(r.deltaBias).toBeNull();
  });

  it('needs at least 30 bars', () => {
    expect(scoreSymbol('X', [bar(0, 1, 1, 1, 1)], '5m', 'sim')).toBeNull();
  });

  it('maps raw points with diminishing returns and grades the result', async () => {
    const { scaleRaw, gradeFor } = await import('../src/engine/scanner-core');
    expect(scaleRaw(0)).toBe(0);
    expect(scaleRaw(16)).toBeGreaterThan(35);   // one strong signal ≈ 41
    expect(scaleRaw(46)).toBeGreaterThan(75);   // sweep + CHoCH + FVG tap ≈ 78 before confluence bonus
    expect(scaleRaw(200)).toBeLessThanOrEqual(100);
    expect([gradeFor(90), gradeFor(72), gradeFor(56), gradeFor(41), gradeFor(20)]).toEqual(['A+', 'A', 'B', 'C', '']);
  });

  it('keeps scores inside 0..100', () => {
    for (let s = 1; s < 20; s++) {
      const { bars } = generateSyntheticBars(50, 0.01, 300_000, 120, seeded(s));
      const r = scoreSymbol('R', bars, '5m', 'sim')!;
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(100);
    }
  });
});

describe('AR(3)', () => {
  it('warms up below 24 bars and forecasts 3 steps after', () => {
    expect(fitAR3([bar(0, 1, 1, 1, 1)]).ready).toBe(false);
    const { bars } = generateSyntheticBars(100, 0.01, 60_000, 60, seeded(3));
    const m = fitAR3(bars);
    expect(m.ready).toBe(true);
    expect(m.forecast).toHaveLength(3);
  });
});
