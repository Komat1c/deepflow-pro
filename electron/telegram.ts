/**
 * Telegram alerts. The bot token is stored encrypted (OS keychain) and only ever used
 * to call sendMessage on the one configured chat. Rate limited to protect the bot.
 */
import fs from 'node:fs';
import { safeStorage } from 'electron';

interface TgConfig { token: string; chatId: string; }

export class Telegram {
  private cfg: TgConfig | null = null;
  private sent: number[] = [];

  constructor(private file: string) {
    try {
      if (fs.existsSync(file) && safeStorage.isEncryptionAvailable()) {
        this.cfg = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
      }
    } catch { this.cfg = null; }
  }

  status() {
    return { configured: !!this.cfg, chatId: this.cfg?.chatId ?? '', tokenHint: this.cfg ? `${this.cfg.token.slice(0, 6)}…` : '' };
  }

  set(token: string, chatId: string): { ok: boolean; error?: string } {
    token = token.trim(); chatId = chatId.trim();
    if (!/^\d+:[\w-]{20,}$/.test(token)) return { ok: false, error: 'That does not look like a bot token (123456:ABC…)' };
    if (!/^-?\d+$/.test(chatId) && !/^@\w+$/.test(chatId)) return { ok: false, error: 'Chat ID should be a number (or @channel)' };
    this.cfg = { token, chatId };
    if (safeStorage.isEncryptionAvailable()) fs.writeFileSync(this.file, safeStorage.encryptString(JSON.stringify(this.cfg)));
    return { ok: true };
  }

  clear(): void {
    this.cfg = null;
    if (fs.existsSync(this.file)) fs.unlinkSync(this.file);
  }

  async send(text: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.cfg) return { ok: false, error: 'Telegram not configured' };
    const now = Date.now();
    this.sent = this.sent.filter((t) => now - t < 60_000);
    if (this.sent.length >= 20) return { ok: false, error: 'Rate limited (20 messages/min)' };
    this.sent.push(now);
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.cfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: this.cfg.chatId, text: String(text).slice(0, 3900), disable_web_page_preview: true })
      });
      const json = (await res.json()) as { ok: boolean; description?: string };
      return json.ok ? { ok: true } : { ok: false, error: json.description ?? `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}
