/**
 * Small encrypted store for secrets on Android (API keys, Telegram token).
 * Data is AES-GCM encrypted with a NON-EXTRACTABLE WebCrypto key kept in IndexedDB, inside the
 * app's private storage. Other apps can't read it, and the raw key can't be exported even by our own code.
 */
const DB = 'DeepFlowVault';
let keyPromise: Promise<CryptoKey> | null = null;

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('k');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function masterKey(): Promise<CryptoKey> {
  if (keyPromise) return keyPromise;
  keyPromise = (async () => {
    const db = await idb();
    const existing = await new Promise<CryptoKey | undefined>((res) => {
      const r = db.transaction('k', 'readonly').objectStore('k').get('aes');
      r.onsuccess = () => res(r.result as CryptoKey | undefined);
      r.onerror = () => res(undefined);
    });
    if (existing) return existing;
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await new Promise<void>((res) => {
      const tx = db.transaction('k', 'readwrite');
      tx.objectStore('k').put(key, 'aes');
      tx.oncomplete = () => res();
      tx.onerror = () => res();
    });
    return key;
  })();
  return keyPromise;
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function vaultSet(name: string, value: unknown): Promise<void> {
  const key = await masterKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(value))));
  localStorage.setItem(`df_vault_${name}`, JSON.stringify({ iv: b64(iv), ct: b64(ct) }));
}

export async function vaultGet<T>(name: string): Promise<T | null> {
  const raw = localStorage.getItem(`df_vault_${name}`);
  if (!raw) return null;
  try {
    const { iv, ct } = JSON.parse(raw);
    const key = await masterKey();
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(ct));
    return JSON.parse(new TextDecoder().decode(pt)) as T;
  } catch {
    return null;
  }
}

export function vaultDelete(name: string): void { localStorage.removeItem(`df_vault_${name}`); }
export function vaultHas(name: string): boolean { return localStorage.getItem(`df_vault_${name}`) !== null; }
