import type { JournalEntry } from '../core/types';

const KEY = 'deepflow_v10_journal';

export function loadJournal(): JournalEntry[] {
  try {
    const raw = localStorage.getItem(KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

export function saveJournal(j: JournalEntry[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(j.slice(0, 5000))); } catch { /* quota */ }
}

const csvCell = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function journalToCsv(j: JournalEntry[]): string {
  const hdr = ['Mode', 'Symbol', 'Side', 'Qty', 'Entry', 'Exit', 'PnL', 'R', 'Setup', 'Reason', 'EntryTime', 'ExitTime', 'Note'];
  const rows = j.map((t) => [
    t.mode, t.symbol, t.side, t.qty, t.entry, t.exit, t.pnl.toFixed(2), t.rMult === null ? '' : t.rMult.toFixed(2),
    t.setupTag, t.reason, new Date(t.entryTs).toISOString(), new Date(t.exitTs).toISOString(), t.note
  ].map(csvCell).join(','));
  return [hdr.join(','), ...rows].join('\n');
}
