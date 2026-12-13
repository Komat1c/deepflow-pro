import { app, BrowserWindow, ipcMain, Menu, net, Notification, nativeImage, powerMonitor, protocol, safeStorage, shell, Tray } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Credentials, Env, PrivateStream, publicGet, signedRequest } from './bybit';
import { Logger } from './logger';
import { Telegram } from './telegram';
import { Updater } from './updater';
import { fetchBot, type BotRequest } from './botApi';

const isDev = process.argv.includes('--dev');
const DEV_URL = 'http://localhost:5173';
const APP_ORIGIN = 'app://deepflow';
const ASSETS = path.join(__dirname, '..', 'assets');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
]);

// one instance only: a second launch focuses the existing window
if (!app.requestSingleInstanceLock()) app.quit();

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let creds: Credentials | null = null;
let stream: PrivateStream | null = null;
let liveLabel = 'Live: offline';
let logger: Logger;
let telegram: Telegram;
let updater: Updater;

const keyFile = () => path.join(app.getPath('userData'), 'bybit-keys.bin');
const log = (lvl: string, msg: string) => logger?.write(lvl, msg);

function loadStoredKeys(): void {
  try {
    if (!fs.existsSync(keyFile()) || !safeStorage.isEncryptionAvailable()) return;
    const parsed = JSON.parse(safeStorage.decryptString(fs.readFileSync(keyFile()))) as Credentials;
    if (parsed.apiKey && parsed.apiSecret && (parsed.env === 'demo' || parsed.env === 'mainnet')) creds = parsed;
  } catch { creds = null; }
}

function keyStatus() {
  return {
    hasKeys: !!creds,
    env: creds?.env ?? null,
    keyHint: creds ? `${creds.apiKey.slice(0, 4)}…${creds.apiKey.slice(-3)}` : '',
    remembered: fs.existsSync(keyFile()),
    encryptionAvailable: safeStorage.isEncryptionAvailable()
  };
}

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function showWindow(): void {
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function updateTrayMenu(): void {
  if (!tray) return;
  tray.setToolTip(`DeepFlow Pro — ${liveLabel}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show DeepFlow Pro', click: showWindow },
    { label: liveLabel, enabled: false },
    { type: 'separator' },
    { label: 'Open log folder', click: () => shell.openPath(logger.dir) },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]));
}

function createTray(): void {
  try {
    const img = nativeImage.createFromPath(path.join(ASSETS, 'tray.png'));
    tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img);
    tray.on('click', showWindow);
    updateTrayMenu();
  } catch (err) {
    log('warn', `Tray unavailable: ${(err as Error).message}`);
  }
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1680,
    height: 980,
    minWidth: 1100,
    minHeight: 640,
    backgroundColor: '#0b0b0e',
    title: `DeepFlow Pro ${app.getVersion()}`,
    icon: path.join(ASSETS, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_ORIGIN) && !url.startsWith(DEV_URL)) e.preventDefault();
  });
  win.webContents.on('render-process-gone', (_e, d) => log('error', `Renderer gone: ${d.reason} (exit ${d.exitCode})`));
  win.webContents.on('unresponsive', () => log('warn', 'Renderer unresponsive'));
  if (isDev) {
    win.loadURL(DEV_URL);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadURL(`${APP_ORIGIN}/index.html`);
  }
  win.on('closed', () => { win = null; });
}

function registerIpc(): void {
  ipcMain.handle('public:get', (_e, p: string, q: Record<string, unknown>) => publicGet(p, q ?? {}));

  // ---- API keys & private stream
  ipcMain.handle('keys:status', () => keyStatus());
  ipcMain.handle('keys:set', (_e, input: { apiKey: string; apiSecret: string; env: Env; remember: boolean }) => {
    const apiKey = String(input?.apiKey ?? '').trim();
    const apiSecret = String(input?.apiSecret ?? '').trim();
    const env: Env = input?.env === 'mainnet' ? 'mainnet' : 'demo';
    if (!apiKey || !apiSecret) return { ok: false, error: 'API key and secret are both required' };
    stream?.stop(); stream = null;
    creds = { apiKey, apiSecret, env };
    if (input.remember) {
      if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'OS keychain encryption is not available; keys kept in memory only' };
      fs.writeFileSync(keyFile(), safeStorage.encryptString(JSON.stringify(creds)));
    } else if (fs.existsSync(keyFile())) fs.unlinkSync(keyFile());
    log('info', `API key set for ${env} (${keyStatus().keyHint})`);
    return { ok: true, status: keyStatus() };
  });
  ipcMain.handle('keys:clear', () => {
    stream?.stop(); stream = null;
    creds = null;
    if (fs.existsSync(keyFile())) fs.unlinkSync(keyFile());
    log('info', 'API keys cleared');
    return keyStatus();
  });
  ipcMain.handle('live:connect', () => {
    if (!creds) return { ok: false, error: 'No API keys set' };
    stream?.stop();
    stream = new PrivateStream(creds, (ev) => {
      if (ev.kind === 'status') {
        liveLabel = `Live (${creds?.env}): ${ev.status}`;
        updateTrayMenu();
        log(ev.status === 'auth_failed' || ev.status === 'error' ? 'error' : 'info', `Private stream ${ev.status} ${ev.detail ?? ''}`);
      }
      send('live:event', ev);
    });
    stream.start();
    return { ok: true };
  });
  ipcMain.handle('live:disconnect', () => {
    stream?.stop(); stream = null;
    liveLabel = 'Live: offline';
    updateTrayMenu();
    return { ok: true };
  });
  ipcMain.handle('trade:request', async (_e, method: 'GET' | 'POST', p: string, params: Record<string, unknown>) => {
    if (!creds) return { ok: false, error: 'No API keys set' };
    const r = await signedRequest(creds, method, p, params ?? {});
    if (method === 'POST') log(r.ok ? 'trade' : 'error', `${p} ${JSON.stringify(params)} → ${r.ok ? 'OK' : r.error}`);
    return r;
  });

  // ---- algo bot control API (validated: http(s) host:port + the bot's own routes only)
  ipcMain.handle('bot:request', (_e, req: BotRequest) => fetchBot(req));

  // ---- notifications & Telegram
  ipcMain.handle('notify:desktop', (_e, title: string, body: string) => {
    if (!Notification.isSupported()) return false;
    const n = new Notification({ title: String(title).slice(0, 120), body: String(body).slice(0, 400), icon: path.join(ASSETS, 'icon.png') });
    n.on('click', showWindow);
    n.show();
    return true;
  });
  ipcMain.handle('telegram:status', () => telegram.status());
  ipcMain.handle('telegram:set', (_e, token: string, chatId: string) => telegram.set(String(token ?? ''), String(chatId ?? '')));
  ipcMain.handle('telegram:clear', () => { telegram.clear(); return telegram.status(); });
  ipcMain.handle('telegram:send', (_e, text: string) => telegram.send(String(text ?? '')));

  // ---- logging
  ipcMain.on('log:write', (_e, level: string, msg: string) => log(String(level).slice(0, 8), String(msg).slice(0, 4000)));
  ipcMain.handle('log:open', () => shell.openPath(logger.dir));

  // ---- app info & updates
  ipcMain.handle('app:info', () => ({ version: app.getVersion(), update: updater.status, logDir: logger.dir, packaged: app.isPackaged }));
  ipcMain.handle('app:checkUpdates', () => updater.check());
  ipcMain.handle('app:installUpdate', () => updater.installNow());
}

app.on('second-instance', showWindow);

app.whenReady().then(() => {
  logger = new Logger(path.join(app.getPath('userData'), 'logs'));
  telegram = new Telegram(path.join(app.getPath('userData'), 'telegram.bin'));
  updater = new Updater((s) => send('app:update', s), log);
  log('info', `DeepFlow Pro ${app.getVersion()} starting (${process.platform}, electron ${process.versions.electron})`);
  if (process.platform === 'win32') app.setAppUserModelId('pro.deepflow.workstation');

  const distDir = path.join(__dirname, '..', 'dist');
  protocol.handle('app', (req) => {
    const { pathname } = new URL(req.url);
    const filePath = path.normalize(path.join(distDir, decodeURIComponent(pathname)));
    if (!filePath.startsWith(distDir)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(filePath).toString());
  });

  loadStoredKeys();
  registerIpc();
  createWindow();
  createTray();
  updater.init();

  // PC woke up / unlocked: tell the renderer to backfill missing candles and reconnect streams
  powerMonitor.on('resume', () => { log('info', 'System resumed'); send('app:resume', Date.now()); });
  powerMonitor.on('unlock-screen', () => send('app:resume', Date.now()));

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

process.on('uncaughtException', (err) => log('error', `Main uncaught: ${err.stack ?? err.message}`));
process.on('unhandledRejection', (err) => log('error', `Main unhandled rejection: ${String((err as Error)?.stack ?? err)}`));

app.on('window-all-closed', () => {
  stream?.stop();
  log('info', 'All windows closed, quitting');
  if (process.platform !== 'darwin') app.quit();
});
