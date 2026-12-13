import { contextBridge, ipcRenderer } from 'electron';

const on = (channel: string) => (cb: (payload: unknown) => void) => {
  const handler = (_e: unknown, payload: unknown) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

/** The only surface the renderer gets. No Node, no secrets. */
contextBridge.exposeInMainWorld('deepflow', {
  isDesktop: true,
  publicGet: (path: string, query: Record<string, unknown>) => ipcRenderer.invoke('public:get', path, query),
  keysStatus: () => ipcRenderer.invoke('keys:status'),
  setKeys: (input: { apiKey: string; apiSecret: string; env: 'demo' | 'mainnet'; remember: boolean }) => ipcRenderer.invoke('keys:set', input),
  clearKeys: () => ipcRenderer.invoke('keys:clear'),
  liveConnect: () => ipcRenderer.invoke('live:connect'),
  liveDisconnect: () => ipcRenderer.invoke('live:disconnect'),
  tradeRequest: (method: 'GET' | 'POST', path: string, params: Record<string, unknown>) => ipcRenderer.invoke('trade:request', method, path, params),
  onLiveEvent: on('live:event'),
  botRequest: (req: unknown) => ipcRenderer.invoke('bot:request', req),

  notifyDesktop: (title: string, body: string) => ipcRenderer.invoke('notify:desktop', title, body),
  telegramStatus: () => ipcRenderer.invoke('telegram:status'),
  telegramSet: (token: string, chatId: string) => ipcRenderer.invoke('telegram:set', token, chatId),
  telegramClear: () => ipcRenderer.invoke('telegram:clear'),
  telegramSend: (text: string) => ipcRenderer.invoke('telegram:send', text),

  log: (level: string, msg: string) => ipcRenderer.send('log:write', level, msg),
  openLogs: () => ipcRenderer.invoke('log:open'),

  appInfo: () => ipcRenderer.invoke('app:info'),
  checkUpdates: () => ipcRenderer.invoke('app:checkUpdates'),
  installUpdate: () => ipcRenderer.invoke('app:installUpdate'),
  onUpdate: on('app:update'),
  onResume: on('app:resume')
});
