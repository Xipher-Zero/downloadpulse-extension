// SPDX-License-Identifier: GPL-2.0-or-later
// EC09 (1.0.17): each server's own browser notifications -- the upgrade that carries the one
// choice every server had to each server connected then, a new connection's defaults (this
// computer's: none; a server elsewhere: finished and needs attention), one server's switch never
// another's, and a server disconnected and connected again as new -- against an in-memory
// chrome.storage and IndexedDB, through the one owner (connection.ts).
import {test} from "node:test";
import assert from "node:assert/strict";

// ── the browser, in memory ────────────────────────────────────────────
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
(globalThis as unknown as {chrome: unknown}).chrome = {storage: {local, session}};

(globalThis as unknown as {chrome: unknown}).chrome = {storage: {local, session}};

const {saveConnection, upgradeConnections, forgetConnection, notifications, everyNotify, setNotify, setServerOrder, renameServer} =
  await import("../../src/shared/connection");
const reset = () => {
  for (const key of Object.keys(local.data)) delete local.data[key];
  for (const key of Object.keys(session.data)) delete session.data[key];
  secrets.clear();
  local.data["consent"] = {version: 3, deviceName: false, at: 1};
};
const saved = (server: string) => ({server, tokenId: "t", label: "Brave on Linux", account: "xz"});
const ALL_ON = {completed: true, failed: true, attention: true};
const NONE = {completed: false, failed: false, attention: false};
const ELSEWHERE = {completed: true, failed: false, attention: true};

test("upgrade: every server connected then keeps the one choice they all had, written once, never over its own", async () => {
  reset();
  const servers = ["http://127.0.0.1:8095", "https://seedbox.example", "http://192.168.1.20:8095"];
  local.data["connections"] = Object.fromEntries(servers.map((server) => [server, saved(server)]));
  local.data["activeServer"] = servers[0];
  local.data["settings"] = {notify: {completed: false, failed: true, attention: false}, hoverIcons: true};
  // Before the upgrade is written (a popup open in between): already that choice.
  for (const server of servers) assert.deepEqual(await notifications(server), {completed: false, failed: true, attention: false});
  await upgradeConnections();
  assert.deepEqual(local.data["serverNotify"], Object.fromEntries(servers.map((server) =>
    [server, {completed: false, failed: true, attention: false}])));
  // The old choice is left as it was (an earlier version, installed again, still finds it).
  assert.deepEqual(local.data["settings"], {notify: {completed: false, failed: true, attention: false}, hoverIcons: true});
  // Repeated (each update, each start): nothing changes, and a server's own choice stays its own.
  await setNotify(servers[1]!, "completed", true);
  await upgradeConnections();
  await upgradeConnections();
  assert.deepEqual(await notifications(servers[1]!), {completed: true, failed: true, attention: false});
  assert.deepEqual(await notifications(servers[0]!), {completed: false, failed: true, attention: false});
});

test("upgrade with no choice ever made: each kind on, as it was by default; a malformed stored value is not a choice", async () => {
  reset();
  local.data["connections"] = {"http://127.0.0.1:8095": saved("http://127.0.0.1:8095")};
  local.data["settings"] = {notify: {completed: "yes", failed: false}};
  local.data["serverNotify"] = {"http://127.0.0.1:8095": {completed: 1}};
  await upgradeConnections();
  assert.deepEqual(await notifications("http://127.0.0.1:8095"), {completed: true, failed: false, attention: true});
  reset();
  local.data["connections"] = {"http://127.0.0.1:8095": saved("http://127.0.0.1:8095")};
  await upgradeConnections();
  assert.deepEqual(local.data["serverNotify"], {"http://127.0.0.1:8095": ALL_ON});
});

test("an interrupted upgrade leaves nothing half-written: the one write is all of it, and the next one finishes it", async () => {
  reset();
  local.data["connections"] = {"http://127.0.0.1:8095": saved("http://127.0.0.1:8095"), "https://a.example": saved("https://a.example")};
  local.data["settings"] = {notify: {completed: false, failed: false, attention: true}};
  const realSet = local.set;
  local.set = async () => { throw new Error("browser closed"); };
  await assert.rejects(upgradeConnections());
  local.set = realSet;
  assert.equal(local.data["serverNotify"], undefined);
  assert.equal(local.data["serverOrder"], undefined);
  await upgradeConnections();
  assert.deepEqual(local.data["serverNotify"], {"http://127.0.0.1:8095": {completed: false, failed: false, attention: true},
    "https://a.example": {completed: false, failed: false, attention: true}});
});

test("a new connection: DownloadPulse on this computer none; a server elsewhere (the network included) finished and needs attention", async () => {
  reset();
  local.data["settings"] = {notify: {completed: false, failed: true, attention: false}};   // never a new server's
  for (const server of ["http://127.0.0.1:8095", "http://localhost:9000", "http://[::1]:8095"]) {
    await saveConnection(saved(server), "tok");
    assert.deepEqual(await notifications(server), NONE, server);
  }
  reset();
  for (const server of ["https://seedbox.example", "http://192.168.1.20:8095", "https://nas.local:8443"]) {
    await saveConnection(saved(server), "tok");
    assert.deepEqual(await notifications(server), ELSEWHERE, server);
  }
});

test("one server's switch is its own; a reconnect keeps it; rename, reorder never touch it; disconnected and connected again it is new", async () => {
  reset();
  const [here, there] = ["http://127.0.0.1:8095", "https://seedbox.example"];
  await saveConnection(saved(here), "tok-1");
  await saveConnection(saved(there), "tok-2");
  await setNotify(here, "failed", true);
  assert.deepEqual(await everyNotify(), {[here]: {...NONE, failed: true}, [there]: ELSEWHERE});
  await saveConnection(saved(here), "tok-1b");                     // renewed: still its own
  await renameServer(there, "Seedbox");
  await setServerOrder([there, here]);
  assert.deepEqual(await everyNotify(), {[here]: {...NONE, failed: true}, [there]: ELSEWHERE});
  // A server not saved is never given a choice.
  await setNotify("https://stranger.example", "completed", true);
  assert.equal("https://stranger.example" in (local.data["serverNotify"] as object), false);
  await forgetConnection(false, here);
  assert.deepEqual(local.data["serverNotify"], {[there]: ELSEWHERE});
  await saveConnection(saved(here), "tok-3");
  assert.deepEqual(await notifications(here), NONE);
  // Its appearance went with it too: connected again, it shows its own once it says it.
  local.data["serverAppearance"] = {[there]: {mode: "dark", dark_palette: "dracula", light_palette: "nord-light"},
    [here]: {mode: "light", dark_palette: "dracula", light_palette: "nord-light"}};
  await forgetConnection(false, here);
  assert.deepEqual(Object.keys(local.data["serverAppearance"] as object), [there]);
});
