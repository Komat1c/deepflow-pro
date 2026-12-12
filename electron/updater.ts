/**
 * Auto-update through GitHub Releases (electron-updater).
 * Inactive until you put your GitHub username/repo in package.json → build.publish.
 */
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

export type UpdateStatus =
  | { state: 'disabled'; detail: string }
  | { state: 'idle' | 'checking' | 'none' | 'downloading' | 'ready' | 'error'; detail?: string; version?: string; percent?: number };

export class Updater {
  status: UpdateStatus = { state: 'disabled', detail: 'Development build' };
  private au: any = null;

  constructor(private emit: (s: UpdateStatus) => void, private log: (lvl: string, msg: string) => void) {}

  init(): void {
    if (!app.isPackaged) { this.set({ state: 'disabled', detail: 'Updates only run in the installed app' }); return; }
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'));
      const owner = pkg?.build?.publish?.owner;
      if (!owner || owner === 'YOUR_GITHUB_USERNAME') {
        this.set({ state: 'disabled', detail: 'Set build.publish.owner/repo in package.json to enable' });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { autoUpdater } = require('electron-updater');
      this.au = autoUpdater;
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;
      autoUpdater.on('checking-for-update', () => this.set({ state: 'checking' }));
      autoUpdater.on('update-available', (i: any) => this.set({ state: 'downloading', version: i?.version, percent: 0 }));
      autoUpdater.on('update-not-available', () => this.set({ state: 'none', detail: `v${app.getVersion()} is the latest` }));
      autoUpdater.on('download-progress', (p: any) => this.set({ state: 'downloading', percent: Math.round(p?.percent ?? 0), version: this.status.state === 'downloading' ? (this.status as any).version : undefined }));
      autoUpdater.on('update-downloaded', (i: any) => this.set({ state: 'ready', version: i?.version, detail: 'Restart to install' }));
      autoUpdater.on('error', (e: Error) => this.set({ state: 'error', detail: e?.message ?? String(e) }));
      this.set({ state: 'idle' });
      setTimeout(() => this.check(), 8_000);
      setInterval(() => this.check(), 6 * 3_600_000);
    } catch (err) {
      this.set({ state: 'error', detail: (err as Error).message });
    }
  }

  check(): UpdateStatus {
    if (this.au) this.au.checkForUpdates().catch((e: Error) => this.set({ state: 'error', detail: e.message }));
    return this.status;
  }

  installNow(): void {
    if (this.au && this.status.state === 'ready') this.au.quitAndInstall();
  }

  private set(s: UpdateStatus) {
    this.status = s;
    if (s.state === 'error' || s.state === 'ready') this.log(s.state === 'error' ? 'warn' : 'info', `Updater: ${s.state} ${s.detail ?? ''} ${'version' in s && s.version ? s.version : ''}`);
    this.emit(s);
  }
}
