// SPDX-License-Identifier: GPL-2.0-or-later
// The extension's secrets (WS-E2 B10): the browser token and a pending
// pairing's device code. They live in the extension origin's IndexedDB,
// which a content script (running in a page's origin) cannot open --
// unlike chrome.storage, which content scripts can read and observe.

const DB = "downloadpulse";
const STORE = "secrets";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = act(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

/**
 * ``token``: an earlier build's single token slot, read only to move it (connection.ts).
 * ``identity@<server>``: that server proves its identity for its token (identity.ts, 1.0.8).
 */
export type SecretName = "token" | `token@${string}` | `identity@${string}` | "device";

/**
 * Kept as structured values, never strings (AUDIT-1.0.16 AC-01; trust.ts): ``trust@<server>``,
 * that server's secured connection (its trust key, a non-extractable CryptoKey, with its epoch and
 * the token it belongs to); ``exchange``, the one secure pairing or upgrade in progress, kept here
 * so the comparison survives the background being stopped while its person compares.
 */
export type ValueName = `trust@${string}` | "exchange";

export async function secret(name: SecretName): Promise<string | null> {
  const value = await run("readonly", (store) => store.get(name) as IDBRequest<unknown>);
  return typeof value === "string" && value ? value : null;
}

export async function setSecret(name: SecretName, value: string | null): Promise<void> {
  await run("readwrite", (store) => (value === null ? store.delete(name) : store.put(value, name)) as IDBRequest<unknown>);
}

/** A structured value (``ValueName``); null when none is kept. */
export async function secretValue<T>(name: ValueName): Promise<T | null> {
  const value = await run("readonly", (store) => store.get(name) as IDBRequest<unknown>);
  return value === undefined || value === null || typeof value === "string" ? null : value as T;
}

export async function setSecretValue(name: ValueName, value: unknown): Promise<void> {
  await run("readwrite", (store) => (value === null ? store.delete(name) : store.put(value, name)) as IDBRequest<unknown>);
}
