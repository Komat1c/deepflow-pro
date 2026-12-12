/**
 * Structure-based stop placement: put the stop just beyond the nearest protective level
 * (order block, fair value gap, swing pivot or the trailing swing extreme).
 */
import type { Side } from '../core/types';
import type { SmcResult } from './smc';

export interface StructureStop { price: number; dist: number; source: string; }

export function structureStop(smc: SmcResult, side: Side, price: number, atr: number, opts = { bufferAtr: 0.15, minAtr: 0.3, maxAtr: 5 }): StructureStop | null {
  if (!(atr > 0) || !Number.isFinite(price)) return null;
  const cands: { level: number; source: string }[] = [];
  if (side === 'long') {
    for (const ob of [...smc.internalOBs, ...smc.swingOBs]) if (ob.dir === 'bull' && ob.bot < price) cands.push({ level: ob.bot, source: 'order block' });
    for (const g of smc.fvgs) if (g.dir === 'bull' && g.bot < price) cands.push({ level: g.bot, source: 'FVG' });
    for (const s of smc.swingLabels) if (s.dir === 'bull' && s.price < price) cands.push({ level: s.price, source: `swing ${s.text}` });
    if (smc.trailing && Number.isFinite(smc.trailing.bot) && smc.trailing.bot < price) cands.push({ level: smc.trailing.bot, source: 'swing low' });
  } else {
    for (const ob of [...smc.internalOBs, ...smc.swingOBs]) if (ob.dir === 'bear' && ob.top > price) cands.push({ level: ob.top, source: 'order block' });
    for (const g of smc.fvgs) if (g.dir === 'bear' && g.top > price) cands.push({ level: g.top, source: 'FVG' });
    for (const s of smc.swingLabels) if (s.dir === 'bear' && s.price > price) cands.push({ level: s.price, source: `swing ${s.text}` });
    if (smc.trailing && Number.isFinite(smc.trailing.top) && smc.trailing.top > price) cands.push({ level: smc.trailing.top, source: 'swing high' });
  }
  let best: StructureStop | null = null;
  for (const c of cands) {
    const stop = side === 'long' ? c.level - opts.bufferAtr * atr : c.level + opts.bufferAtr * atr;
    const dist = Math.abs(price - stop);
    if (dist < opts.minAtr * atr || dist > opts.maxAtr * atr) continue;
    if (!best || dist < best.dist) best = { price: stop, dist, source: c.source };
  }
  return best;
}
