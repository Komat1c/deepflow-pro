/**
 * Bot tab: connect to the DeepFlow bot (Termux / PC), watch it, and edit its strategies & risk.
 * All requests go through bridge.botRequest when available (Electron main / Android native HTTP).
 */
import type { App } from '../app/App';
import { fetchBot, type BotRequest, type BotResponse } from '../bot/api';
import type { BotConfig, BotMode, BotStatus, RiskConfig, RuleCondition, StrategyConfig, Tf } from '../bot/types';
import { bridge } from '../core/bridge';
import { esc } from '../core/util';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const LS_KEY = 'df_bot_conn';

type PublicConfig = Omit<BotConfig, 'keys' | 'telegram' | 'api'> & { keys: { demo: boolean; live: boolean }; telegram: { chatId: string } | null };

let conn: { base: string; token: string } = (() => {
  try { return { base: 'http://127.0.0.1:8790', token: '', ...JSON.parse(localStorage.getItem(LS_KEY) || '{}') }; }
  catch { return { base: 'http://127.0.0.1:8790', token: '' }; }
})();
let status: BotStatus | null = null;
let config: PublicConfig | null = null;
let poll: number | undefined;
let app: App;

async function call(method: BotRequest['method'], path: string, body?: unknown): Promise<BotResponse> {
  const req: BotRequest = { base: conn.base, token: conn.token, method, path, body };
  return bridge?.botRequest ? bridge.botRequest(req) : fetchBot(req);
}

const TFS: Tf[] = ['1m', '5m', '15m', '1H', '4H'];
const MODE_BADGE: Record<BotMode, string> = { paper: 'badge-cyan', demo: 'badge-amber', live: 'badge-red' };
const px = (n: number | null) => (n === null ? '—' : String(Number(n.toPrecision(10))));
const sign = (n: number, d = 2) => `${n >= 0 ? '+' : ''}${n.toFixed(d)}`;
const ago = (ts: number) => { const s = Math.max(0, Math.round((Date.now() - ts) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };

// ------------------------------------------------------------------ rendering
function renderConnected(on: boolean) {
  $('botConnect').classList.toggle('hidden', on);
  $('botMain').classList.toggle('hidden', !on);
}

function renderStatus() {
  if (!status) return;
  const s = status;
  $('botModeBadge').className = `badge ${MODE_BADGE[s.mode]}`;
  $('botModeBadge').textContent = s.mode === 'live' ? 'LIVE — REAL MONEY' : s.mode.toUpperCase();
  $('botPausedBadge').classList.toggle('hidden', !s.paused);
  $('botPausedBadge').title = s.pauseReason;
  $('botPauseBtn').textContent = s.paused ? '▶ Resume' : '⏸ Pause';
  $('botEquity').textContent = `$${s.equity.toFixed(2)}`;
  $('botToday').textContent = `${s.today.trades} · ${sign(s.today.netR)}R`;
  $('botToday').className = `kv-val ${s.today.netR > 0 ? 'up' : s.today.netR < 0 ? 'down' : ''}`;
  $('botNext').textContent = s.nextCycleAt ? `in ${Math.max(0, Math.round((s.nextCycleAt - Date.now()) / 1000))}s` : '—';
  $('botMeta').textContent = `v${s.version} · ${s.exchange} · up ${ago(s.startedAt)}${s.paused ? ` · paused: ${s.pauseReason}` : ''}`;

  const g = s.gate;
  const pct = g.need ? Math.min(100, (g.trades / g.need) * 100) : 100;
  $('botGate').innerHTML = g.next
    ? `<div class="row-between"><span>Next: <b>${g.next.toUpperCase()}</b></span><span class="badge ${g.eligible ? 'badge-green' : 'badge-violet'}">${g.eligible ? 'ELIGIBLE' : 'NOT YET'}</span></div>
       <div class="bot-bar"><div style="width:${pct}%"></div></div>
       <div class="dim">${g.trades}/${g.need} trades · expectancy ${sign(g.expectancyR)}R · win ${(g.winRate * 100).toFixed(0)}% · max DD ${g.maxDrawdownR.toFixed(1)}R</div>
       ${g.reasons.length ? `<div class="dim">${g.reasons.map(esc).join(' · ')}</div>` : ''}`
    : '<div class="dim">Live is the last stage.</div>';
  ($('botPromoteBtn') as HTMLButtonElement).disabled = !g.eligible;
  ($('botDemoteBtn') as HTMLButtonElement).disabled = s.mode === 'paper';

  $('botPositions').innerHTML = s.positions.length
    ? s.positions.map((p) => `<div class="bot-row"><span class="${p.side === 'long' ? 'up' : 'down'}"><b>${p.side.toUpperCase()}</b> ${esc(p.symbol)}</span>
        <span>${px(p.qty)} @ ${px(p.entry)}</span><span class="dim">SL ${px(p.sl)} · TP ${px(p.tp)}</span>
        <span class="${p.upnl >= 0 ? 'up' : 'down'}">${sign(p.upnl)}${p.r !== null ? ` (${sign(p.r)}R)` : ''}</span><span class="dim">${esc(p.strategy)}</span></div>`).join('')
    : '<div class="empty">No bot positions</div>';

  $('botSignals').innerHTML = s.recentSignals.length
    ? s.recentSignals.slice(0, 20).map((x) => `<div class="bot-row"><span class="${x.side === 'long' ? 'up' : 'down'}">${x.side === 'long' ? '▲' : '▼'} ${esc(x.symbol)} ${x.tf}</span>
        <span class="dim">${esc(x.strategyId)} · ${Math.round(x.score)}</span><span>${esc(x.action)}</span><span class="dim">${ago(x.at)} ago</span>
        <span class="dim wrap">${x.reasons.map(esc).join(' · ')}</span></div>`).join('')
    : '<div class="empty">No signals yet — the bot checks each timeframe a few seconds after the candle closes.</div>';

  $('botLogs').innerHTML = s.logs.slice(0, 80).map((l) => `<div class="log-${l.level === 'error' ? 'err' : l.level === 'warn' ? 'amber' : l.level === 'trade' ? 'ok' : 'dim'}"><span class="dim">${new Date(l.ts).toLocaleTimeString()}</span> ${esc(l.msg)}</div>`).join('');
}

function stratSummary(s: StrategyConfig): string {
  const base = `${s.tf} · ${s.side} · stop ${s.stop.mode} ${s.stop.value} · ${s.rr}R`;
  if (s.type === 'scanner') return `Scanner ≥${s.minScore}${s.presets.includes('all') ? '' : ` [${s.presets.join(', ')}]`}${s.htfAlignedOnly && s.htf !== 'off' ? ` · ${s.htf} aligned` : ''} · ${base}`;
  if (s.type === 'rules') return `${s.conditions.length} rules · ${base}`;
  return `${s.algo.replace('_', ' ')} ${Object.entries(s.params).map(([k, v]) => `${k}=${v}`).join(' ')} · ${base}`;
}

function renderConfig() {
  if (!config) return;
  const c = config;
  $('botStrategies').innerHTML = c.strategies.map((s, i) => `
    <div class="bot-strat ${s.enabled ? 'on' : ''}">
      <label class="switch"><input type="checkbox" data-bot-toggle="${i}" ${s.enabled ? 'checked' : ''}/><span></span></label>
      <div class="grow"><div><b>${esc(s.name)}</b> <span class="badge badge-violet">${s.type}</span></div><div class="dim">${esc(stratSummary(s))}</div></div>
      <button class="btn btn-xs" data-bot-edit="${i}">Edit</button>
    </div>`).join('');

  const r = c.risk;
  const field = (k: keyof RiskConfig, label: string, step = '1') => `<label class="bot-field"><span>${label}</span><input type="number" step="${step}" data-risk="${k}" value="${r[k] as number}"/></label>`;
  $('botRisk').innerHTML = `
    ${field('riskPctPerTrade', 'Risk per trade %', '0.05')}
    ${field('maxOpenPositions', 'Max open positions')}
    ${field('maxDailyLossR', 'Daily loss stop (R)', '0.5')}
    ${field('maxTradesPerDay', 'Max trades / day')}
    ${field('maxLeverage', 'Max leverage', '1')}
    ${field('cooldownMinutes', 'Cooldown per symbol (min)', '5')}
    ${field('maxChaseR', 'Skip if price ran (R)', '0.1')}
    <label class="bot-field"><span>Universe</span><select id="botUniverse">
      ${['majors', 'top30', 'top60'].map((u) => `<option value="${u}" ${c.universe === u ? 'selected' : ''}>${u}</option>`).join('')}
      <option value="custom" ${Array.isArray(c.universe) ? 'selected' : ''}>custom list</option></select></label>
    <label class="bot-field full ${Array.isArray(c.universe) ? '' : 'hidden'}" id="botUniverseListWrap"><span>Symbols (comma separated)</span>
      <input type="text" id="botUniverseList" value="${Array.isArray(c.universe) ? esc(c.universe.join(', ')) : ''}"/></label>
    <div class="bot-field full"><span>Sessions (UTC) — none ticked = trade all</span><div class="row-gap">
      ${(['ASIA', 'LONDON', 'NEW YORK', 'OFF'] as const).map((x) => `<label class="chk"><input type="checkbox" data-sess="${x}" ${r.sessions.includes(x) ? 'checked' : ''}/> ${x}</label>`).join('')}
    </div></div>
    <label class="bot-field"><span>Paper balance $</span><input type="number" step="100" id="botPaperBal" value="${c.paperBalance}"/></label>
    <div class="bot-field full dim">Keys: demo ${c.keys.demo ? '✅' : '—'} · live ${c.keys.live ? '✅' : '—'} · Telegram ${c.telegram ? '✅' : '—'} (set these in Termux: <code>keys demo</code>, <code>telegram</code>)</div>`;
  $('botUniverse').onchange = () => $('botUniverseListWrap').classList.toggle('hidden', ($('botUniverse') as HTMLSelectElement).value !== 'custom');
}

// ------------------------------------------------------------------ actions
async function refresh(full = false) {
  const r = await call('GET', '/status');
  if (!r.ok) {
    $('botConnErr').textContent = r.error ?? 'error';
    if (r.status === 401 || !status) { stopPolling(); renderConnected(false); }
    else $('botMeta').textContent = `⚠ ${r.error}`;
    return false;
  }
  $('botConnErr').textContent = '';
  status = r.data as BotStatus;
  renderConnected(true);
  renderStatus();
  if (full || !config) {
    const c = await call('GET', '/config');
    if (c.ok) { config = c.data as PublicConfig; renderConfig(); }
  }
  return true;
}

function startPolling() { stopPolling(); poll = window.setInterval(() => { if (document.visibilityState === 'visible' && isVisible()) void refresh(); }, 4000); }
function stopPolling() { if (poll) clearInterval(poll); poll = undefined; }
const isVisible = () => $('tab-bot').classList.contains('active');

async function act(path: string, body?: unknown, okMsg?: string) {
  const r = await call('POST', path, body);
  if (!r.ok) { app.ui.toast(`✘ ${r.error}`); return false; }
  status = r.data?.status ?? r.data;
  renderStatus();
  if (okMsg) app.ui.toast(okMsg);
  return true;
}

async function saveConfig(patch: Partial<PublicConfig>, msg = 'Bot settings saved') {
  const r = await call('PUT', '/config', patch);
  if (!r.ok) { app.ui.toast(`✘ ${r.error}`); return false; }
  config = r.data as PublicConfig;
  renderConfig();
  app.ui.toast(msg);
  return true;
}

function readRisk(): Partial<PublicConfig> | null {
  if (!config) return null;
  const risk: Partial<RiskConfig> = {};
  document.querySelectorAll<HTMLInputElement>('[data-risk]').forEach((i) => { (risk as any)[i.dataset.risk!] = Number(i.value); });
  risk.sessions = Array.from(document.querySelectorAll<HTMLInputElement>('[data-sess]')).filter((i) => i.checked).map((i) => i.dataset.sess as RiskConfig['sessions'][number]);
  const u = ($('botUniverse') as HTMLSelectElement).value;
  const universe = u === 'custom'
    ? ($('botUniverseList') as HTMLInputElement).value.split(/[\s,]+/).map((x) => x.trim().toUpperCase()).filter(Boolean).map((x) => (x.endsWith('USDT') ? x : `${x}USDT`))
    : u as PublicConfig['universe'];
  if (Array.isArray(universe) && !universe.length) { app.ui.toast('Add at least one symbol'); return null; }
  return { risk: risk as RiskConfig, universe, paperBalance: Number(($('botPaperBal') as HTMLInputElement).value) };
}

// ------------------------------------------------------------------ strategy editor
const SIGNALS: [string, string][] = [['sweep', 'Liquidity sweep'], ['choch', 'CHoCH'], ['bos', 'BOS'], ['fvg', 'FVG'], ['ifvg', 'Inverse FVG'], ['ob', 'Order block'], ['discount_premium', 'In discount/premium'], ['absorption', 'Absorption'], ['bb_breakout', 'BB breakout'], ['squeeze', 'BB squeeze'], ['funding', 'Funding extreme'], ['oi', 'OI rising'], ['htf_aligned', 'HTF aligned']];
const METRICS: [string, string][] = [['score', 'Score'], ['rvol', 'Relative volume'], ['confluence', 'Confluence groups'], ['rsi', 'RSI 14'], ['change_pct', 'Bar change %'], ['atr_pct', 'ATR %']];
const PRESETS: [string, string][] = [['all', 'All setups'], ['smc_reversal', 'SMC reversal'], ['of_absorption', 'Orderflow absorption'], ['ifvg_momentum', 'iFVG momentum'], ['vol_squeeze', 'Volatility squeeze']];
const CLASSIC_PARAMS: Record<string, [string, string, number][]> = {
  ema_cross: [['fast', 'Fast EMA', 20], ['slow', 'Slow EMA', 50], ['trend', 'Trend EMA (0 = off)', 200]],
  donchian_breakout: [['len', 'Channel length', 20]],
  rsi_reversion: [['len', 'RSI length', 14], ['lo', 'Buy below', 30], ['hi', 'Sell above', 70], ['trend', 'Trend EMA (0 = off)', 200]]
};

let editing: { index: number | null; s: StrategyConfig } | null = null;

const opt = (pairs: [string, string][], cur: string) => pairs.map(([v, l]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`).join('');

function conditionRow(c: RuleCondition, i: number): string {
  const kind = `<select data-c="${i}" data-f="kind">${opt([['signal', 'Signal'], ['metric', 'Metric'], ['trend', 'Trend']], c.kind)}</select>`;
  let rest = '';
  if (c.kind === 'signal') rest = `<select data-c="${i}" data-f="key">${opt(SIGNALS, c.key)}</select><span class="dim">is present</span>`;
  if (c.kind === 'metric') rest = `<select data-c="${i}" data-f="key">${opt(METRICS, c.key)}</select><select data-c="${i}" data-f="op">${opt([['>', '>'], ['>=', '≥'], ['<', '<'], ['<=', '≤']], c.op)}</select><input type="number" step="any" class="w66" data-c="${i}" data-f="value" value="${c.value}"/>`;
  if (c.kind === 'trend') rest = `<span>close</span><select data-c="${i}" data-f="key">${opt([['above_ema', 'above'], ['below_ema', 'below']], c.key)}</select><span>EMA</span><input type="number" class="w58" data-c="${i}" data-f="len" value="${c.len}"/>`;
  return `<div class="rule-row">${i ? '<span class="dim and">AND</span>' : '<span class="dim and">IF</span>'}${kind}${rest}<button class="btn btn-xs btn-danger" data-c-del="${i}">✕</button></div>`;
}

function renderEditor() {
  if (!editing) return;
  const s = editing.s;
  const common = `
    <div class="bot-form">
      <label class="bot-field full"><span>Name</span><input type="text" id="seName" value="${esc(s.name)}"/></label>
      <label class="bot-field"><span>Timeframe</span><select id="seTf">${opt(TFS.map((t) => [t, t]), s.tf)}</select></label>
      <label class="bot-field"><span>Direction</span><select id="seSide">${opt([['both', 'Long & short'], ['long', 'Long only'], ['short', 'Short only']], s.side)}</select></label>
      <label class="bot-field"><span>Stop</span><select id="seStopMode">${opt([['structure', 'Structure (swing ± ATR buffer)'], ['atr', 'ATR multiple'], ['pct', '% of price']], s.stop.mode)}</select></label>
      <label class="bot-field"><span>${s.stop.mode === 'pct' ? 'Stop %' : s.stop.mode === 'atr' ? 'ATR ×' : 'Max ATR ×'}</span><input type="number" step="0.1" id="seStopVal" value="${s.stop.value}"/></label>
      <label class="bot-field"><span>Target (R multiple)</span><input type="number" step="0.25" id="seRr" value="${s.rr}"/></label>
      <label class="bot-field"><span>TP1 at R (blank = off)</span><input type="number" step="0.25" id="seTp1" value="${s.mgmt.tp1R ?? ''}"/></label>
      <label class="bot-field"><span>TP1 size %</span><input type="number" step="5" id="seTp1Pct" value="${s.mgmt.tp1Pct}"/></label>
      <label class="bot-field"><span>Move SL to BE after TP1</span><input type="checkbox" id="seBe" ${s.mgmt.beAfterTp1 ? 'checked' : ''}/></label>
      <label class="bot-field"><span>Trail distance R (blank = off)</span><input type="number" step="0.25" id="seTrail" value="${s.mgmt.trailR ?? ''}"/></label>
      <label class="bot-field"><span>Trail starts at R</span><input type="number" step="0.25" id="seTrailAct" value="${s.mgmt.trailActR}"/></label>
    </div>`;
  let specific = '';
  if (s.type === 'scanner') {
    specific = `<div class="section-hdr">SCANNER SETUP</div><div class="bot-form">
      <label class="bot-field"><span>Min score (A = 70, A+ = 85)</span><input type="number" id="seMinScore" value="${s.minScore}"/></label>
      <label class="bot-field"><span>Min confluence groups (0-4)</span><input type="number" min="0" max="4" id="seMinConf" value="${s.minConfluence}"/></label>
      <label class="bot-field"><span>Higher timeframe</span><select id="seHtf">${opt([['off', 'Off'], ['15m', '15m'], ['1H', '1H'], ['4H', '4H']], s.htf)}</select></label>
      <label class="bot-field"><span>Only trade with HTF trend</span><input type="checkbox" id="seHtfOnly" ${s.htfAlignedOnly ? 'checked' : ''}/></label>
      <div class="bot-field full"><span>Presets</span><div class="row-gap wrap">${PRESETS.map(([v, l]) => `<label class="chk"><input type="checkbox" data-preset="${v}" ${s.presets.includes(v as never) ? 'checked' : ''}/> ${l}</label>`).join('')}</div></div>
    </div>`;
  } else if (s.type === 'rules') {
    specific = `<div class="section-hdr row-between"><span>RULES — all must be true on the closed candle</span><button class="btn btn-xs" id="seAddRule">+ Condition</button></div>
      <div id="seRules" class="rules">${s.conditions.map(conditionRow).join('') || '<div class="empty">Add a condition</div>'}</div>
      <div class="bot-form"><label class="bot-field"><span>HTF for “HTF aligned”</span><select id="seHtf">${opt([['off', 'Off'], ['15m', '15m'], ['1H', '1H'], ['4H', '4H']], s.htf)}</select></label></div>
      <div class="note">Direction comes from the setup's bias (e.g. a bullish sweep + CHoCH → long). Use “Direction” above to allow only longs or shorts.</div>`;
  } else {
    specific = `<div class="section-hdr">CLASSIC STRATEGY</div><div class="bot-form">
      <label class="bot-field"><span>Algorithm</span><select id="seAlgo">${opt([['ema_cross', 'EMA crossover'], ['donchian_breakout', 'Donchian breakout'], ['rsi_reversion', 'RSI mean reversion']], s.algo)}</select></label>
      ${(CLASSIC_PARAMS[s.algo] ?? []).map(([k, l, d]) => `<label class="bot-field"><span>${l}</span><input type="number" data-param="${k}" value="${s.params[k] ?? d}"/></label>`).join('')}
    </div>`;
  }
  $('botStratBody').innerHTML = common + specific;
  $('botStratTitle').textContent = editing.index === null ? 'New strategy' : `Edit: ${s.name}`;
  ($('botStratDelete') as HTMLElement).classList.toggle('hidden', editing.index === null);

  // live re-render on structural changes
  $('seStopMode').onchange = () => { readEditor(); renderEditor(); };
  const algo = document.getElementById('seAlgo') as HTMLSelectElement | null;
  if (algo) algo.onchange = () => { readEditor(); if (editing!.s.type === 'classic') editing!.s.params = Object.fromEntries((CLASSIC_PARAMS[editing!.s.algo] ?? []).map(([k, , d]) => [k, d])); renderEditor(); };
  const add = document.getElementById('seAddRule');
  if (add) add.onclick = () => { readEditor(); if (editing!.s.type === 'rules') editing!.s.conditions.push({ kind: 'signal', key: 'sweep' }); renderEditor(); };
  document.querySelectorAll<HTMLElement>('[data-c-del]').forEach((b) => b.onclick = () => { readEditor(); if (editing!.s.type === 'rules') editing!.s.conditions.splice(Number(b.dataset.cDel), 1); renderEditor(); });
  document.querySelectorAll<HTMLSelectElement>('[data-f="kind"]').forEach((sel) => sel.onchange = () => {
    readEditor();
    if (editing!.s.type !== 'rules') return;
    const i = Number(sel.dataset.c);
    editing!.s.conditions[i] = sel.value === 'metric' ? { kind: 'metric', key: 'rvol', op: '>=', value: 1.5 } : sel.value === 'trend' ? { kind: 'trend', key: 'above_ema', len: 200 } : { kind: 'signal', key: 'sweep' };
    renderEditor();
  });
}

function readEditor() {
  if (!editing) return;
  const s = editing.s;
  const v = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';
  const n = (id: string) => Number(v(id));
  const optNum = (id: string) => (v(id).trim() === '' ? null : Number(v(id)));
  const chk = (id: string) => !!(document.getElementById(id) as HTMLInputElement | null)?.checked;
  s.name = v('seName').trim() || s.name;
  s.tf = v('seTf') as Tf;
  s.side = v('seSide') as StrategyConfig['side'];
  s.stop = { mode: v('seStopMode') as StrategyConfig['stop']['mode'], value: n('seStopVal') };
  s.rr = n('seRr');
  s.mgmt = { tp1R: optNum('seTp1'), tp1Pct: n('seTp1Pct'), beAfterTp1: chk('seBe'), trailR: optNum('seTrail'), trailActR: n('seTrailAct') };
  if (s.type === 'scanner') {
    s.minScore = n('seMinScore'); s.minConfluence = n('seMinConf');
    s.htf = v('seHtf') as typeof s.htf; s.htfAlignedOnly = chk('seHtfOnly');
    const p = Array.from(document.querySelectorAll<HTMLInputElement>('[data-preset]')).filter((i) => i.checked).map((i) => i.dataset.preset!);
    s.presets = (p.length ? p : ['all']) as typeof s.presets;
  } else if (s.type === 'rules') {
    s.htf = v('seHtf') as typeof s.htf;
    s.conditions = s.conditions.map((c, i) => {
      const f = (name: string) => (document.querySelector(`[data-c="${i}"][data-f="${name}"]`) as HTMLInputElement | null)?.value;
      if (c.kind === 'signal') return { kind: 'signal', key: (f('key') ?? c.key) as typeof c.key };
      if (c.kind === 'metric') return { kind: 'metric', key: (f('key') ?? c.key) as typeof c.key, op: (f('op') ?? c.op) as typeof c.op, value: Number(f('value') ?? c.value) };
      return { kind: 'trend', key: (f('key') ?? c.key) as typeof c.key, len: Number(f('len') ?? c.len) };
    });
  } else {
    s.algo = (v('seAlgo') || s.algo) as typeof s.algo;
    document.querySelectorAll<HTMLInputElement>('[data-param]').forEach((i) => { s.params[i.dataset.param!] = Number(i.value); });
  }
}

function openEditor(index: number | null, s: StrategyConfig) {
  editing = { index, s: structuredClone(s) };
  renderEditor();
  $('botStratModal').classList.add('open');
}

function newStrategy(type: StrategyConfig['type']): StrategyConfig {
  const base = { id: `${type}-${Date.now().toString(36)}`, enabled: false, tf: '15m' as Tf, side: 'both' as const, stop: { mode: 'structure' as const, value: 1.5 }, rr: 2, mgmt: { tp1R: null, tp1Pct: 50, beAfterTp1: true, trailR: null, trailActR: 1 } };
  if (type === 'scanner') return { ...base, type, name: 'New scanner strategy', minScore: 70, presets: ['all'], htf: '1H', htfAlignedOnly: true, minConfluence: 3 };
  if (type === 'rules') return { ...base, type, name: 'My new rules', htf: 'off', conditions: [{ kind: 'signal', key: 'sweep' }, { kind: 'signal', key: 'choch' }] };
  return { ...base, type, name: 'EMA crossover', algo: 'ema_cross', tf: '1H', stop: { mode: 'atr', value: 2 }, params: { fast: 20, slow: 50, trend: 200 } };
}

// ------------------------------------------------------------------ binding
export function bindBotPanel(a: App) {
  app = a;
  ($('botBase') as HTMLInputElement).value = conn.base;
  ($('botToken') as HTMLInputElement).value = conn.token;

  $('botConnectBtn').onclick = async () => {
    conn = { base: ($('botBase') as HTMLInputElement).value.trim().replace(/\/$/, ''), token: ($('botToken') as HTMLInputElement).value.trim() };
    try { localStorage.setItem(LS_KEY, JSON.stringify(conn)); } catch { /* ignore */ }
    $('botConnErr').textContent = 'Connecting…';
    if (await refresh(true)) { startPolling(); app.ui.toast('Connected to bot'); }
  };
  $('botDisconnectBtn').onclick = () => { stopPolling(); status = null; config = null; renderConnected(false); };
  $('botRefreshBtn').onclick = () => void refresh(true);
  $('botPauseBtn').onclick = () => void act(status?.paused ? '/resume' : '/pause', {}, status?.paused ? '▶ Bot resumed' : '⏸ Bot paused');
  $('botRunBtn').onclick = async () => { const r = await call('POST', '/run'); app.ui.toast(r.ok ? `Checked now: ${r.data.signals} signal(s)` : `✘ ${r.error}`); void refresh(); };
  $('botFlattenBtn').onclick = async () => {
    if (!(await app.ui.confirm('Kill switch', 'Close <b>all bot positions</b> at market, cancel its orders, and pause the bot?', 'Flatten & pause'))) return;
    await act('/flatten', {}, '🛑 Flattened and paused');
  };
  $('botPromoteBtn').onclick = async () => {
    const next = status?.gate.next;
    if (!next) return;
    const warn = next === 'live'
      ? '<p class="down"><b>LIVE uses real money.</b> Use a separate sub-account with only what you can afford to lose, and an API key without withdrawal rights.</p>'
      : '<p>Demo uses Bybit demo-trading funds (no real money).</p>';
    const ok = await app.ui.confirm(`Promote bot to ${next.toUpperCase()}?`, `${warn}<p>Type <b>CONFIRM</b> to continue:</p><input type="text" id="botConfirmInp" autocomplete="off" style="width:100%"/>`, 'Promote');
    const typed = (document.getElementById('botConfirmInp') as HTMLInputElement | null)?.value.trim() ?? '';
    if (!ok) return;
    await act('/promote', { target: next, confirm: typed }, `Bot is now ${next.toUpperCase()}`);
  };
  $('botDemoteBtn').onclick = async () => {
    const target: BotMode | null = status?.mode === 'live' ? 'demo' : status?.mode === 'demo' ? 'paper' : null;
    if (!target) return;
    if (!(await app.ui.confirm(`Move bot down to ${target.toUpperCase()}?`, 'The bot must have no open positions.', 'Move down'))) return;
    await act('/demote', { target }, `Bot is now ${target.toUpperCase()}`);
  };

  $('botStrategies').addEventListener('change', async (e) => {
    const t = e.target as HTMLInputElement;
    if (!t.dataset.botToggle || !config) return;
    const strategies = structuredClone(config.strategies);
    strategies[Number(t.dataset.botToggle)].enabled = t.checked;
    if (!(await saveConfig({ strategies }, t.checked ? 'Strategy on' : 'Strategy off'))) t.checked = !t.checked;
  });
  $('botStrategies').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-bot-edit]');
    if (b && config) openEditor(Number(b.dataset.botEdit), config.strategies[Number(b.dataset.botEdit)]);
  });
  $('botAddStrat').onchange = () => {
    const sel = $('botAddStrat') as HTMLSelectElement;
    if (sel.value) openEditor(null, newStrategy(sel.value as StrategyConfig['type']));
    sel.value = '';
  };
  $('botRiskSave').onclick = () => { const p = readRisk(); if (p) void saveConfig(p, 'Risk settings saved'); };

  $('botStratSave').onclick = async () => {
    if (!editing || !config) return;
    readEditor();
    const strategies = structuredClone(config.strategies);
    if (editing.index === null) strategies.push(editing.s); else strategies[editing.index] = editing.s;
    if (await saveConfig({ strategies }, 'Strategy saved')) { $('botStratModal').classList.remove('open'); editing = null; }
  };
  $('botStratDelete').onclick = async () => {
    if (!editing || editing.index === null || !config) return;
    if (!(await app.ui.confirm('Delete strategy?', `Delete “${esc(editing.s.name)}”? Its past trades stay in the journal.`, 'Delete'))) return;
    const strategies = config.strategies.filter((_, i) => i !== editing!.index);
    if (await saveConfig({ strategies }, 'Strategy deleted')) { $('botStratModal').classList.remove('open'); editing = null; }
  };

  // refresh when the tab is opened
  document.querySelectorAll<HTMLElement>('[data-tab="bot"], [data-more="bot"]').forEach((el) => el.addEventListener('click', () => {
    if (conn.token) void refresh(true).then((ok) => ok && startPolling());
  }));
  if (conn.token) void refresh(true).then((ok) => ok && startPolling());
}
