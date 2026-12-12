/** Short-horizon AR(3) on log-free simple returns, fitted by OLS. Purely descriptive — not a signal. */
import type { OHLCBar } from '../core/types';
import { clamp } from '../core/util';

export interface ARModel { ready: boolean; forecast: number[]; regime: 'WARMUP' | 'TRENDING' | 'MEAN-REVERT' | 'BALANCED'; slope: number; }

export function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < n; i++) {
    let max = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[max][i])) max = r;
    [M[i], M[max]] = [M[max], M[i]];
    if (Math.abs(M[i][i]) < 1e-14) return null;
    for (let r = i + 1; r < n; r++) {
      const f = M[r][i] / M[i][i];
      for (let c = i; c <= n; c++) M[r][c] -= f * M[i][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i][n];
    for (let c = i + 1; c < n; c++) s -= M[i][c] * x[c];
    x[i] = s / M[i][i];
  }
  return x;
}

export function fitAR3(bars: OHLCBar[]): ARModel {
  if (bars.length < 24) return { ready: false, forecast: [], regime: 'WARMUP', slope: 0 };
  const rets: number[] = [];
  for (let i = 1; i < bars.length; i++) rets.push((bars[i].close - bars[i - 1].close) / Math.max(1e-12, bars[i - 1].close));
  const A = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
  const b = [0, 0, 0, 0];
  for (let t = 3; t < rets.length; t++) {
    const x = [1, rets[t - 1], rets[t - 2], rets[t - 3]];
    for (let i = 0; i < 4; i++) {
      b[i] += x[i] * rets[t];
      for (let j = 0; j < 4; j++) A[i][j] += x[i] * x[j];
    }
  }
  for (let i = 0; i < 4; i++) A[i][i] += 1e-12;
  const w = solveLinear(A, b) ?? [0, 0, 0, 0];
  const phi = w[1] + w[2] + w[3];
  const regime = phi > 0.15 ? 'TRENDING' : phi < -0.15 ? 'MEAN-REVERT' : 'BALANCED';
  const last = bars[bars.length - 1].close;
  let r1 = rets[rets.length - 1], r2 = rets[rets.length - 2], r3 = rets[rets.length - 3];
  let cur = last;
  const forecast: number[] = [];
  for (let h = 0; h < 3; h++) {
    const pred = clamp(w[0] + w[1] * r1 + w[2] * r2 + w[3] * r3, -0.015, 0.015);
    cur *= 1 + pred;
    forecast.push(cur);
    r3 = r2; r2 = r1; r1 = pred;
  }
  return { ready: true, forecast, regime, slope: (cur - last) / Math.max(1e-12, last) };
}
