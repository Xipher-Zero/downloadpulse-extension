// SPDX-License-Identifier: GPL-2.0-or-later
// The cleared-list (1.0.13; one writer since 1.0.15, audit R2-D1): what the person took off
// this browser's list stays off across restarts and comes back only when active again; it is
// deleted with its server's connection, and a popup still showing that server never writes it
// back. The background script is loaded against an in-memory browser, and the popup's requests
// reach it the way the browser delivers them.
import {test} from "node:test";
import assert from "node:assert/strict";

type Listener = (...args: unknown[]) => unknown;
const event = () => {
  const listeners: Listener[] = [];
  return {listeners, addListener: (listener: Listener) => void listeners.push(listener)};
};
const area = () => {
  const data: Record<string, unknown> = {};
  return {
    data,
    get: async (keys?: string | string[] | null) => {
      if (keys === null || keys === undefined) return structuredClone(data);
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((key) => key in data)
        .map((key) => [key, structuredClone(data[key])]));
    },
    set: async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items)),
    remove: async (keys: string | string[]) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; },
  };
};
const local = area(), session = area();
const secrets = new Map<string, unknown>();
const request = <T>(result: () => T) => {
  const value: {result?: T; onsuccess?: () => void} = {};
  queueMicrotask(() => { value.result = result(); value.onsuccess?.(); });
  return value;
};
(globalThis as unknown as {indexedDB: unknown}).indexedDB = {
  open: () => {
    const opened: {result?: unknown; onsuccess?: () => void; onupgradeneeded?: () => void} = {};
    queueMicrotask(() => {
      opened.result = {
        close: () => undefined,
        transaction: () => {
          const tx: {oncomplete?: () => void; objectStore: () => unknown} = {
            objectStore: () => ({
              get: (key: string) => { const r = request(() => secrets.get(key)); queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.())); return r; },
              put: (value: unknown, key: string) => { const r = request(() => secrets.set(key, value)); queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.())); return r; },
              delete: (key: string) => { const r = request(() => secrets.delete(key)); queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.())); return r; },
            }),
          };
          return tx;
        },
        createObjectStore: () => undefined,
      };
      opened.onsuccess?.();
    });
    return opened;
  },
};

const EXTENSION = "chrome-extension://cleared-test/";
const POPUP = EXTENSION + "popup/popup.html";
const onMessage = event();

/** One request the way the browser delivers it, from ``url``: answered through ``respond``, or not at all. */
function deliver(message: unknown, url: string, tab?: {id: number}): Promise<unknown> {
  return new Promise((resolve) => {
    let answered = false;
    const respond = (answer: unknown) => { answered = true; resolve(answer); };
    const sender = {id: "cleared-test", url, ...(tab ? {tab, frameId: 0} : {})};
    const asynchronous = onMessage.listeners.map((listener) => listener(message, sender, respond))
      .some((result) => result === true);
    if (!asynchronous && !answered) resolve(undefined);
  });
}

(globalThis as unknown as {chrome: unknown}).chrome = {
  runtime: {
    id: "cleared-test", onMessage, onInstalled: event(), onStartup: event(),
    getURL: (path: string) => EXTENSION + path,
    getPlatformInfo: async () => ({os: "linux", arch: "x86-64"}),
    // Every runtime message here is the popup's.
    sendMessage: (message: unknown) => deliver(message, POPUP),
  },
  storage: {local, session, onChanged: event()},
  permissions: {onAdded: event(), onRemoved: event(), contains: async () => false, remove: async () => false},
  alarms: {onAlarm: event(), create: async () => undefined, clear: async () => true},
  tabs: {query: async () => [], create: async () => ({}), sendMessage: async () => undefined},
  i18n: {getMessage: (key: string) => key, getUILanguage: () => "en"},
  cookies: {getAll: async () => []},
  action: {setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined},
};

await import("../../src/background/index");
const {saveConnection, forgetConnection} = await import("../../src/shared/connection");
const {clearedFor, clearedKey, isCleared, markCleared} = await import("../../src/shared/cleared");

const A = "http://127.0.0.1:9311", B = "https://dp.example.net";
const saved = (server: string) => ({server, tokenId: "t", label: "Brave on Linux", account: "xz"});
const reset = async () => {
  for (const key of Object.keys(local.data)) delete local.data[key];
  for (const key of Object.keys(session.data)) delete session.data[key];
  secrets.clear();
  local.data["consent"] = {version: 3, deviceName: false, at: 1};
  await saveConnection(saved(A), "dp_token-a");
  await saveConnection(saved(B), "dp_token-b");
};

test("Clear keeps each server's entries off the list in storage.local; one comes back only when active again", async () => {
  await reset();
  await markCleared([{server: A, id: "a1", cursor: 5}, {server: B, id: "b1", cursor: 7}]);
  // In storage.local: a browser restart (storage.session emptied) keeps them.
  for (const key of Object.keys(session.data)) delete session.data[key];
  const cleared = await clearedFor([A, B]);
  assert.deepEqual(cleared, {[A]: {a1: 5}, [B]: {b1: 7}});
  // Settled and merely changed since: stays off. Active again (a later cursor, unsettled): back.
  assert.equal(isCleared(cleared[A]!, {id: "a1", cursor: 9}, true), true);
  assert.equal(isCleared(cleared[A]!, {id: "a1", cursor: 9}, false), false);
  assert.equal(isCleared(cleared[A]!, {id: "a1", cursor: 5}, false), true);
});

test("disconnect deletes that server's cleared-list, and a popup still showing it never writes it back (R2-D1)", async () => {
  await reset();
  await markCleared([{server: A, id: "a1", cursor: 5}, {server: B, id: "b1", cursor: 7}]);
  await forgetConnection(true, A);
  assert.equal(clearedKey(A) in local.data, false, "deleted on disconnect");
  // The popup, drawn before the disconnect, takes Clear and Remove from list for A's rows.
  await markCleared([{server: A, id: "a1", cursor: 5}, {server: A, id: "a2", cursor: 6}]);
  await markCleared([{server: A, id: "a3", cursor: 8}, {server: B, id: "b2", cursor: 9}]);
  assert.equal(clearedKey(A) in local.data, false, "a disconnected server's cleared-list stays deleted");
  // The server still connected is unaffected.
  assert.deepEqual((await clearedFor([B]))[B], {b1: 7, b2: 9});
});

test("only the extension's own pages may clear: a web page's request writes nothing", async () => {
  await reset();
  const answer = await deliver({type: "dp-mark-cleared", entries: [{server: A, id: "x", cursor: 1}]},
    "https://hostile.example/", {id: 3});
  assert.equal(answer, undefined);
  assert.equal(clearedKey(A) in local.data, false);
});
