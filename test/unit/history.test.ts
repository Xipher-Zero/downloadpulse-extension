// SPDX-License-Identifier: GPL-2.0-or-later
// A removed connection's history (1.0.19, H): kept dormant when the connection is removed (by
// the person, or a revoked token), shown again only for the same server connected again with the
// same account, never with its source or anything of the connection's authority; restored rows
// leave only by Remove from list or Clear, written by the background alone. The background script
// is loaded against an in-memory browser, as cleared.test.ts does.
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

const EXTENSION = "chrome-extension://history-test/";
const POPUP = EXTENSION + "popup/popup.html";
const onMessage = event();

/** One request the way the browser delivers it, from ``url``: answered through ``respond``, or not at all. */
function deliver(message: unknown, url: string, tab?: {id: number}): Promise<unknown> {
  return new Promise((resolve) => {
    let answered = false;
    const respond = (answer: unknown) => { answered = true; resolve(answer); };
    const sender = {id: "history-test", url, ...(tab ? {tab, frameId: 0} : {})};
    const asynchronous = onMessage.listeners.map((listener) => listener(message, sender, respond))
      .some((result) => result === true);
    if (!asynchronous && !answered) resolve(undefined);
  });
}

(globalThis as unknown as {chrome: unknown}).chrome = {
  runtime: {
    id: "history-test", onMessage, onInstalled: event(), onStartup: event(),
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
const {markCleared} = await import("../../src/shared/cleared");
const {historyKey, shownHistory} = await import("../../src/shared/history");
const {listOrder} = await import("../../src/shared/list-order");

const A = "http://127.0.0.1:9311", B = "https://dp.example.net", C = "https://c.example.net", D = "https://d.example.net";
const saved = (server: string, account = "xz") => ({server, tokenId: "t", label: "Brave on Linux", account});
const job = (id: string, cursor: number, phase = "completed", extra: Record<string, unknown> = {}) => ({
  id, cursor, submitted_at: `2026-12-1${cursor % 10}T10:00:00Z`, display_name: `${id}.bin`, name: `${id} title`,
  source: {url: `https://files.example/${id}?token=secret`}, phase, reason: phase === "processing" ? "downloading" : null,
  actionability: "", paused_by: null, progress: {percent: 40}, estimate: null, ...extra});
const listing = (server: string, jobs: ReturnType<typeof job>[]) => {
  session.data[`jobs@${server}`] = Object.fromEntries(jobs.map((item) => [item.id, item]));
};
const reset = async () => {
  for (const key of Object.keys(local.data)) delete local.data[key];
  for (const key of Object.keys(session.data)) delete session.data[key];
  secrets.clear();
  local.data["consent"] = {version: 4, deviceName: false, at: 1};
  await saveConnection(saved(A), "dp_token-a");
  await saveConnection(saved(B), "dp_token-b");
};

test("removed and connected again with the same account: its rows come back, in order, as history only", async () => {
  await reset();
  listing(A, [job("a1", 3), job("a2", 5, "processing"), job("a3", 4, "failed"), job("a4", 6, "withdrawn", {reason: "handed_off"}),
    job("a5", 7)]);
  await markCleared([{server: A, id: "a5", cursor: 7}]);
  await forgetConnection(false, A);
  // Removed: nothing shown for it, its list and token gone; B untouched.
  assert.deepEqual(await shownHistory({[B]: "xz"}), {});
  assert.equal(`jobs@${A}` in session.data, false);
  assert.equal(secrets.has(`token@${A}`), false);
  await saveConnection(saved(A), "dp_token-a2");
  const shown = (await shownHistory({[A]: "xz"}))[A]!;
  // Newest first, the cleared one and a handed-off playlist left out.
  assert.deepEqual(shown.map((row) => row.id), ["a2", "a3", "a1"]);
  // Only what history keeps: never the source (its link), the figures, or anything else.
  assert.deepEqual(Object.keys(shown[0]!).sort(), ["cursor", "display_name", "id", "name", "phase", "submitted_at"]);
  assert.equal(JSON.stringify(local.data).includes("token=secret"), false);
});

test("another account at the same address, or no connection: nothing is shown, and it stays dormant", async () => {
  await reset();
  listing(A, [job("a1", 3)]);
  await forgetConnection(false, A);
  await saveConnection(saved(A, "someone-else"), "dp_token-other");
  assert.deepEqual(await shownHistory({[A]: "someone-else"}), {});
  assert.equal(historyKey(A, "xz") in local.data, true, "kept for the account it belongs to");
  // That account's connection removed in turn (H2: another instance is untouched), and the first
  // account connected again: its own rows, as they were.
  listing(A, [job("o1", 9)]);
  await forgetConnection(false, A);
  assert.equal(historyKey(A, "someone-else") in local.data, true);
  await saveConnection(saved(A), "dp_token-again");
  assert.deepEqual((await shownHistory({[A]: "xz"}))[A]!.map((row) => row.id), ["a1"]);
  assert.deepEqual((await shownHistory({[A]: "someone-else"}))[A]!.map((row) => row.id), ["o1"]);
  assert.deepEqual(await shownHistory({}), {});
});

test("a revoked token's removal keeps it too; removed again before restoring, earlier rows stay behind newer ones", async () => {
  await reset();
  listing(A, [job("a1", 3)]);
  await forgetConnection(true, A);
  await saveConnection(saved(A), "dp_token-a2");
  // The new connection's own download (its cursors are its own), sent after reconnecting.
  listing(A, [job("n1", 2, "completed", {submitted_at: "2026-12-19T10:00:00Z"})]);
  await forgetConnection(false, A);
  await saveConnection(saved(A), "dp_token-a3");
  assert.deepEqual((await shownHistory({[A]: "xz"}))[A]!.map((row) => row.id), ["n1", "a1"]);
});

test("Remove from list and Clear drop restored rows for good, through the background only", async () => {
  await reset();
  listing(A, [job("a1", 3), job("a2", 4, "processing")]);
  await forgetConnection(false, A);
  await saveConnection(saved(A), "dp_token-a2");
  // A web page cannot.
  assert.equal(await deliver({type: "dp-history-drop", server: A, account: "xz", ids: ["a1"]}, "https://hostile.example/", {id: 3}), undefined);
  assert.equal((await shownHistory({[A]: "xz"}))[A]!.length, 2);
  // Malformed, or not naming the history it is from: refused.
  assert.equal(await deliver({type: "dp-history-drop", server: A, account: "xz", ids: [1]}, POPUP), undefined);
  assert.equal(await deliver({type: "dp-history-drop", server: A, ids: ["a1"]}, POPUP), undefined);
  assert.equal((await shownHistory({[A]: "xz"}))[A]!.length, 2);
  await deliver({type: "dp-history-drop", server: A, account: "xz", ids: ["a1"]}, POPUP);
  assert.deepEqual((await shownHistory({[A]: "xz"}))[A]!.map((row) => row.id), ["a2"]);
  await deliver({type: "dp-history-drop", server: A, account: "xz", ids: ["a2"]}, POPUP);
  assert.equal(historyKey(A, "xz") in local.data, false, "nothing left: deleted");
});

test("history is kept for at most three removed connections: the oldest removed goes first", async () => {
  await reset();
  await saveConnection(saved(C), "dp_token-c");
  for (const [server, at] of [[A, 1], [B, 2], [C, 3]] as const) {
    listing(server, [job(`${server}-x`, 1)]);
    await forgetConnection(false, server);
    (local.data[historyKey(server, "xz")] as {at: number}).at = at;
  }
  await saveConnection(saved(D), "dp_token-d");
  listing(D, [job("d1", 1)]);
  await forgetConnection(false, D);
  assert.deepEqual([A, B, C, D].map((server) => historyKey(server, "xz") in local.data), [false, true, true, true]);
});

test("a Remove from list sent before the account changes acts on the history it was shown from, never the new account's", async () => {
  await reset();
  listing(A, [job("a1", 3), job("a2", 4)]);
  await forgetConnection(false, A);
  await saveConnection(saved(A, "someone-else"), "dp_token-other");
  listing(A, [job("a1", 5)]);           // the same download ID in the other account's own list
  await forgetConnection(false, A);
  await saveConnection(saved(A), "dp_token-xz");
  assert.deepEqual((await shownHistory({[A]: "xz"}))[A]!.map((row) => row.id), ["a2", "a1"]);
  // The popup removes "a1" from xz's restored rows; before the background writes it, A is connected
  // again as the other account.
  await forgetConnection(false, A);
  await saveConnection(saved(A, "someone-else"), "dp_token-other2");
  await deliver({type: "dp-history-drop", server: A, account: "xz", ids: ["a1"]}, POPUP);
  assert.deepEqual((await shownHistory({[A]: "someone-else"}))[A]!.map((row) => row.id), ["a1"], "the other account's untouched");
  assert.deepEqual((local.data[historyKey(A, "xz")] as {rows: {id: string}[]}).rows.map((row) => row.id), ["a2"]);
});

test("kept in the order the list showed, DownloadPulse's queue order included, and restored in it", async () => {
  await reset();
  // Change order a2, a3, a1; the person moved a3 above a2 in DownloadPulse's queue (the order the
  // popup was last given, background/queue.ts), so the list showed a3, a2, a1.
  listing(A, [job("a1", 3, "processing"), job("a2", 5, "processing"), job("a3", 4, "processing")]);
  session.data[`queueShown@${A}`] = ["a3", "a2"];
  await forgetConnection(false, A);
  assert.equal(`queueShown@${A}` in session.data, false, "noted only while connected");
  await saveConnection(saved(A), "dp_token-a2");
  const kept = (await shownHistory({[A]: "xz"}))[A]!;
  assert.deepEqual(kept.map((row) => row.id), ["a3", "a2", "a1"]);
  // Restored among another server's downloads (newest sent first), the kept order is never re-sorted,
  // and no queue places a restored row.
  const restored = kept.map((row) => ({job: row, server: A, history: true as const}));
  // Sent between a3 (the 14th) and a1 (the 13th, 10:00); a2 was sent last (the 15th), yet stays below a3.
  const other = {job: {id: "b1", cursor: 1, submitted_at: "2026-12-13T12:00:00Z"}, server: B};
  assert.deepEqual(listOrder([other, ...restored], 2).map((entry) => entry.job.id), ["a3", "a2", "b1", "a1"]);
  assert.deepEqual(listOrder(restored, 1).map((entry) => entry.job.id), ["a3", "a2", "a1"]);
});

test("a queue answer that arrives after its connection was removed, or replaced, notes nothing", async () => {
  // The popup's own request (``dp-queue-get``) through the background, DownloadPulse's answer held
  // until the connection it was asked with is gone: then retired only, or replaced at the same address.
  const real = globalThis.fetch;
  let answer: (jobs: string[]) => void = () => undefined;
  let asked = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (new URL(String(input)).pathname !== "/api/browser/v1/queue") return new Response(null, {status: 404});
    asked++;
    return await new Promise<Response>((resolve) => { answer = (jobs) => resolve(Response.json({jobs})); });
  }) as typeof fetch;
  try {
    for (const replaced of [false, true]) {
      await reset();
      session.data[`capabilities@${A}`] = {queueOrder: true};
      const before = asked;
      const reply = deliver({type: "dp-queue-get", server: A}, POPUP);
      while (asked === before) await new Promise((resolve) => setTimeout(resolve, 1));
      await forgetConnection(false, A);
      if (replaced) {
        await saveConnection(saved(A, "someone-else"), "dp_token-other");
        session.data[`queueShown@${A}`] = ["n1"];          // the new connection's own, as its popup was given
      }
      answer(["a2", "a1"]);
      await reply;
      if (replaced) assert.deepEqual(session.data[`queueShown@${A}`], ["n1"], "the replacement's own untouched");
      else assert.equal(`queueShown@${A}` in session.data, false, "not recreated for a removed connection");
    }
    // The same request with its connection still there is noted (the oracle discriminates).
    await reset();
    session.data[`capabilities@${A}`] = {queueOrder: true};
    const before = asked;
    const reply = deliver({type: "dp-queue-get", server: A}, POPUP);
    while (asked === before) await new Promise((resolve) => setTimeout(resolve, 1));
    answer(["a2", "a1"]);
    await reply;
    assert.deepEqual(session.data[`queueShown@${A}`], ["a2", "a1"]);
  } finally {
    globalThis.fetch = real;
  }
});
