// SPDX-License-Identifier: GPL-2.0-or-later
// A minimal in-memory IndexedDB for node tests: just what secrets.ts uses (open, one object store,
// get/put/delete/getAllKeys, transaction completion). Values are kept by reference, as a CryptoKey
// is kept in the browser (structured clone keeps it non-extractable).
type Handler = (() => void) | null;

class Request<T> {
  result!: T;
  error: unknown = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
  onupgradeneeded: Handler = null;
}

const databases = new Map<string, Map<string, Map<unknown, unknown>>>();

function transaction(stores: Map<string, Map<unknown, unknown>>, name: string) {
  const pending: (() => void)[] = [];
  const tx = {
    oncomplete: null as Handler, onerror: null as Handler, onabort: null as Handler, error: null,
    objectStore: () => {
      const data = stores.get(name)!;
      const op = <T>(act: () => T) => {
        const request = new Request<T>();
        pending.push(() => {
          request.result = act();
          request.onsuccess?.();
        });
        return request;
      };
      return {
        transaction: tx,
        get: (key: unknown) => op(() => data.get(key)),
        put: (value: unknown, key: unknown) => op(() => { data.set(key, value); return key; }),
        delete: (key: unknown) => op(() => { data.delete(key); return undefined; }),
        getAllKeys: () => op(() => [...data.keys()]),
      };
    },
  };
  setTimeout(() => {
    while (pending.length) pending.shift()!();
    tx.oncomplete?.();
  }, 0);
  return tx;
}

export function installIndexedDb(): void {
  (globalThis as {indexedDB?: unknown}).indexedDB = {
    open(name: string) {
      const request = new Request<unknown>();
      setTimeout(() => {
        let stores = databases.get(name);
        const fresh = !stores;
        if (!stores) databases.set(name, stores = new Map());
        const db = {
          createObjectStore: (store: string) => stores!.set(store, new Map()),
          transaction: (store: string) => transaction(stores!, store),
          close: () => undefined,
        };
        request.result = db;
        if (fresh) request.onupgradeneeded?.();
        request.onsuccess?.();
      }, 0);
      return request;
    },
  };
}
