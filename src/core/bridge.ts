/** Typed access to the Electron preload bridge. Undefined when running in a plain browser. */

export interface BridgeResult<T = any> { ok: boolean; result?: T; error?: string; retCode?: number; }

export interface KeyStatus {
  hasKeys: boolean;
  env: 'demo' | 'mainnet' | null;
  keyHint: string;
  remembered: boolean;
  encryptionAvailable: boolean;
}

export type LiveEvent =
  | { kind: 'status'; status: 'connecting' | 'authed' | 'auth_failed' | 'closed' | 'error'; detail?: string }
  | { kind: 'topic'; topic: string; data: any };

export interface DeepflowBridge {
  isDesktop: true;
  /** 'desktop' (Electron) or 'android' (Capacitor); undefined = desktop for older builds */
  platform?: 'desktop' | 'android';
  publicGet(path: string, query: Record<string, unknown>): Promise<BridgeResult>;
  keysStatus(): Promise<KeyStatus>;
  setKeys(input: { apiKey: string; apiSecret: string; env: 'demo' | 'mainnet'; remember: boolean }): Promise<{ ok: boolean; error?: string; status?: KeyStatus }>;
  clearKeys(): Promise<KeyStatus>;
  liveConnect(): Promise<{ ok: boolean; error?: string }>;
  liveDisconnect(): Promise<{ ok: boolean }>;
  tradeRequest(method: 'GET' | 'POST', path: string, params: Record<string, unknown>): Promise<BridgeResult>;
  onLiveEvent(cb: (ev: LiveEvent) => void): () => void;

  notifyDesktop(title: string, body: string): Promise<boolean>;
  telegramStatus(): Promise<{ configured: boolean; chatId: string; tokenHint: string }>;
  telegramSet(token: string, chatId: string): Promise<{ ok: boolean; error?: string }>;
  telegramClear(): Promise<{ configured: boolean; chatId: string; tokenHint: string }>;
  telegramSend(text: string): Promise<{ ok: boolean; error?: string }>;

  log(level: string, msg: string): void;
  openLogs(): Promise<string>;

  appInfo(): Promise<{ version: string; update: UpdateStatus; logDir: string; packaged: boolean }>;
  checkUpdates(): Promise<UpdateStatus>;
  installUpdate(): Promise<void>;
  onUpdate(cb: (s: UpdateStatus) => void): () => void;
  onResume(cb: (ts: number) => void): () => void;
  /** talk to the DeepFlow bot's local control API (avoids CSP/CORS limits) */
  botRequest?(req: import('../bot/api').BotRequest): Promise<import('../bot/api').BotResponse>;
}

export interface UpdateStatus { state: 'disabled' | 'idle' | 'checking' | 'none' | 'downloading' | 'ready' | 'error'; detail?: string; version?: string; percent?: number; }

declare global {
  interface Window { deepflow?: DeepflowBridge; }
}

export const bridge: DeepflowBridge | undefined = typeof window !== 'undefined' ? window.deepflow : undefined;
export const isDesktop = !!bridge;

export const isAndroid = bridge?.platform === 'android';
