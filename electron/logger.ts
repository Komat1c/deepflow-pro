/** Daily rotating log file in <userData>/logs, kept for 14 days. */
import fs from 'node:fs';
import path from 'node:path';

export class Logger {
  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.prune();
  }

  private file(): string {
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return path.join(this.dir, `deepflow-${day}.log`);
  }

  write(level: string, msg: string): void {
    const line = `${new Date().toISOString()} [${level.toUpperCase().padEnd(5)}] ${String(msg).replace(/\s+$/g, '')}\n`;
    try { fs.appendFileSync(this.file(), line); } catch { /* disk full / locked: never crash the app over logging */ }
  }

  prune(keepDays = 14): void {
    try {
      const cutoff = Date.now() - keepDays * 86_400_000;
      for (const f of fs.readdirSync(this.dir)) {
        const p = path.join(this.dir, f);
        if (f.endsWith('.log') && fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      }
    } catch { /* ignore */ }
  }
}
