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
const created: string[] = [];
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
  // The notifications raised (monitor.ts ``notify``), by ID.
  notifications: {create: async (id: string) => void created.push(id), onClicked: event()},
};

await import("../../src/background/index");
const {saveConnection, forgetConnection} = await import("../../src/shared/connection");
const {markCleared} = await import("../../src/shared/cleared");
const {historyKey, shownHistory} = await import("../../src/shared/history");
const {listOrder} = await import("../../src/shared/list-order");

const A = "http://127.0.0.1:9311", B = "https://dp.example.net", C = "https://c.example.net", D = "https://d.example.net";
// Each account's correspondence (its DownloadPulse's opaque value, AUDIT-1.0.17 R2-1); the names
// shown are only names.
const XZ = "xzCorrespondence0000a1", OTHER = "otherCorrespondence0b2";
const WHO: Record<string, {account: string; correspondence: string}> = {
  [XZ]: {account: "xz", correspondence: XZ}, [OTHER]: {account: "someone-else", correspondence: OTHER}};
const saved = (server: string, who: string = XZ) => ({server, tokenId: "t", label: "Brave on Linux", ...WHO[who]!});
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
  assert.deepEqual(await shownHistory({[B]: XZ}), {});
  assert.equal(`jobs@${A}` in session.data, false);
  assert.equal(secrets.has(`token@${A}`), false);
  await saveConnection(saved(A), "dp_token-a2");
  const shown = (await shownHistory({[A]: XZ}))[A]!;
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
  await saveConnection(saved(A, OTHER), "dp_token-other");
  assert.deepEqual(await shownHistory({[A]: OTHER}), {});
  assert.equal(historyKey(A, XZ) in local.data, true, "kept for the account it belongs to");
  // That account's connection removed in turn (H2: another instance is untouched), and the first
  // account connected again: its own rows, as they were.
  listing(A, [job("o1", 9)]);
  await forgetConnection(false, A);
  assert.equal(historyKey(A, OTHER) in local.data, true);
  await saveConnection(saved(A), "dp_token-again");
  assert.deepEqual((await shownHistory({[A]: XZ}))[A]!.map((row) => row.id), ["a1"]);
  assert.deepEqual((await shownHistory({[A]: OTHER}))[A]!.map((row) => row.id), ["o1"]);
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
  assert.deepEqual((await shownHistory({[A]: XZ}))[A]!.map((row) => row.id), ["n1", "a1"]);
});

test("Remove from list and Clear drop restored rows for good, through the background only", async () => {
  await reset();
  listing(A, [job("a1", 3), job("a2", 4, "processing")]);
  await forgetConnection(false, A);
  await saveConnection(saved(A), "dp_token-a2");
  // A web page cannot.
  assert.equal(await deliver({type: "dp-history-drop", server: A, correspondence: XZ, ids: ["a1"]}, "https://hostile.example/", {id: 3}), undefined);
  assert.equal((await shownHistory({[A]: XZ}))[A]!.length, 2);
  // Malformed, or not naming the history it is from: refused.
  assert.equal(await deliver({type: "dp-history-drop", server: A, correspondence: XZ, ids: [1]}, POPUP), undefined);
  assert.equal(await deliver({type: "dp-history-drop", server: A, ids: ["a1"]}, POPUP), undefined);
  assert.equal((await shownHistory({[A]: XZ}))[A]!.length, 2);
  await deliver({type: "dp-history-drop", server: A, correspondence: XZ, ids: ["a1"]}, POPUP);
  assert.deepEqual((await shownHistory({[A]: XZ}))[A]!.map((row) => row.id), ["a2"]);
  await deliver({type: "dp-history-drop", server: A, correspondence: XZ, ids: ["a2"]}, POPUP);
  assert.equal(historyKey(A, XZ) in local.data, false, "nothing left: deleted");
});

test("history is kept for at most three removed connections: the oldest removed goes first", async () => {
  await reset();
  await saveConnection(saved(C), "dp_token-c");
  for (const [server, at] of [[A, 1], [B, 2], [C, 3]] as const) {
    listing(server, [job(`${server}-x`, 1)]);
    await forgetConnection(false, server);
    (local.data[historyKey(server, XZ)] as {at: number}).at = at;
  }
  await saveConnection(saved(D), "dp_token-d");
  listing(D, [job("d1", 1)]);
  await forgetConnection(false, D);
  assert.deepEqual([A, B, C, D].map((server) => historyKey(server, XZ) in local.data), [false, true, true, true]);
});

test("a Remove from list sent before the account changes acts on the history it was shown from, never the new account's", async () => {
  await reset();
  listing(A, [job("a1", 3), job("a2", 4)]);
  await forgetConnection(false, A);
  await saveConnection(saved(A, OTHER), "dp_token-other");
  listing(A, [job("a1", 5)]);           // the same download ID in the other account's own list
  await forgetConnection(false, A);
  await saveConnection(saved(A), "dp_token-xz");
  assert.deepEqual((await shownHistory({[A]: XZ}))[A]!.map((row) => row.id), ["a2", "a1"]);
  // The popup removes "a1" from xz's restored rows; before the background writes it, A is connected
  // again as the other account.
  await forgetConnection(false, A);
  await saveConnection(saved(A, OTHER), "dp_token-other2");
  await deliver({type: "dp-history-drop", server: A, correspondence: XZ, ids: ["a1"]}, POPUP);
  assert.deepEqual((await shownHistory({[A]: OTHER}))[A]!.map((row) => row.id), ["a1"], "the other account's untouched");
  assert.deepEqual((local.data[historyKey(A, XZ)] as {rows: {id: string}[]}).rows.map((row) => row.id), ["a2"]);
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
  const kept = (await shownHistory({[A]: XZ}))[A]!;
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
        await saveConnection(saved(A, OTHER), "dp_token-other");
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

test("the kept queue order is DownloadPulse's newest answer: nothing else replaces it, and an empty one does", async () => {
  const real = globalThis.fetch;
  const KEY = `queueShown@${A}`;
  // Each request to the queue, answered when the test says: by position, the method it was made with.
  const asked: {method: string; answer: (response: Response) => void}[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).pathname !== "/api/browser/v1/queue") return new Response(null, {status: 404});
    return await new Promise<Response>((resolve) => asked.push({method: init?.method ?? "GET", answer: resolve}));
  }) as typeof fetch;
  const made = async (count: number) => { while (asked.length < count) await new Promise((done) => setTimeout(done, 1)); };
  /** The popup's own request, on its way; ``say`` answers it and gives what the popup is told. */
  const read = async () => {
    const n = asked.length;
    const reply = deliver({type: "dp-queue-get", server: A}, POPUP);
    await made(n + 1);
    return {say: (body: unknown, status = 200) => { asked[n]!.answer(Response.json(body, {status})); return reply; }};
  };
  const start = async () => {
    await reset();
    session.data[`capabilities@${A}`] = {queueOrder: true};
    session.data[KEY] = ["a3", "a1"];
  };
  try {
    // Not read (an error, a proxy's own 404 or 405 -- whether an order is offered is the session's to say --, an answer that names no order, or one with an entry that is no download's ID: never
    // the rest of it): kept, and said to be unknown.
    for (const [body, status] of [[{detail: "x"}, 500], [{detail: "Not Found"}, 404], [{}, 405], [{jobs: []}, 502], [{}, 200], [{jobs: ["a1", 7]}, 200], [{jobs: [7, null]}, 200]] as const) {
      await start();
      assert.deepEqual(await (await read()).say(body, status), {jobs: null});
      assert.deepEqual(session.data[KEY], ["a3", "a1"], `${status} ${JSON.stringify(body)}`);
    }
    // Nothing says yet whether it offers one: not asked, kept. Said not to: none.
    await start();
    delete session.data[`capabilities@${A}`];
    const before = asked.length;
    assert.deepEqual(await deliver({type: "dp-queue-get", server: A}, POPUP), {jobs: null});
    assert.equal(asked.length, before);
    assert.deepEqual(session.data[KEY], ["a3", "a1"]);
    session.data[`capabilities@${A}`] = {queueOrder: false};
    assert.deepEqual(await deliver({type: "dp-queue-get", server: A}, POPUP), {jobs: []});
    assert.deepEqual(session.data[KEY], []);
    // DownloadPulse's own empty order replaces the one kept.
    await start();
    assert.deepEqual(await (await read()).say({jobs: []}), {jobs: []});
    assert.deepEqual(session.data[KEY], []);
    // Two reads answered the other way round: the later one's stays.
    await start();
    const first = await read(), second = await read();
    await second.say({jobs: ["a1", "a3"]});
    await first.say({jobs: ["a3", "a1", "gone"]});
    assert.deepEqual(session.data[KEY], ["a1", "a3"]);
    // A read made before a move was taken, answered after it: the move's order stays; a read made after it counts.
    await start();
    const early = await read();
    const n = asked.length;
    const moved = deliver({type: "dp-queue-move", server: A, order: ["a1", "a3"], expected: ["a3", "a1"]}, POPUP);
    await made(n + 1);
    assert.equal(asked[n]!.method, "POST");
    asked[n]!.answer(Response.json({jobs: ["a1", "a3"]}));
    assert.deepEqual(await moved, {jobs: ["a1", "a3"]});
    await early.say({jobs: ["a3", "a1"]});
    assert.deepEqual(session.data[KEY], ["a1", "a3"]);
    await (await read()).say({jobs: ["a3", "a1"]});
    assert.deepEqual(session.data[KEY], ["a3", "a1"]);
    // A move answered with such an order: none is taken from it (the popup asks for the order again).
    await start();
    const next = asked.length;
    const unclear = deliver({type: "dp-queue-move", server: A, order: ["a1", "a3"], expected: ["a3", "a1"]}, POPUP);
    await made(next + 1);
    asked[next]!.answer(Response.json({jobs: ["a1", 7]}));
    assert.deepEqual(await unclear, {jobs: null});
    assert.deepEqual(session.data[KEY], ["a3", "a1"]);
    // The same order again is not written again (a write redraws every open popup).
    const set = session.set;
    let writes = 0;
    session.set = async (items) => { if (KEY in items) writes += 1; return set(items); };
    try { await (await read()).say({jobs: ["a3", "a1"]}); } finally { session.set = set; }
    assert.equal(writes, 0);
  } finally {
    globalThis.fetch = real;
  }
});

// ── AUDIT-1.0.17 R2-1 / R2-2: linked by correspondence, never by name ──────────────────

const PAT1 = "pat1Correspondence0aaa", PAT2 = "pat2Correspondence0bbb";
const pat = (server: string, correspondence: string | undefined) =>
  ({server, tokenId: "t", label: "Brave on Linux", account: "Pat", ...(correspondence ? {correspondence} : {})});

test("two accounts sharing one name: neither is ever shown the other's history", async () => {
  await reset();
  await saveConnection(pat(A, PAT1), "dp_token-pat1");
  listing(A, [job("p1", 3)]);
  await forgetConnection(false, A);
  await saveConnection(pat(A, PAT2), "dp_token-pat2");
  assert.deepEqual(await shownHistory({[A]: PAT2}), {}, "the same name, another account");
  listing(A, [job("q1", 4)]);
  await forgetConnection(false, A);
  await saveConnection(pat(A, PAT1), "dp_token-pat1b");
  assert.deepEqual((await shownHistory({[A]: PAT1}))[A]!.map((row) => row.id), ["p1"]);
  // Renamed there, the same account: its own still (the name never links anything).
  await forgetConnection(false, A);
  await saveConnection({...pat(A, PAT2), account: "Patricia"}, "dp_token-pat2b");
  assert.deepEqual((await shownHistory({[A]: PAT2}))[A]!.map((row) => row.id), ["q1"]);
});

test("a DownloadPulse naming no correspondence keeps and restores no history", async () => {
  await reset();
  await saveConnection(pat(A, undefined), "dp_token-old");
  listing(A, [job("o1", 3)]);
  await forgetConnection(false, A);
  assert.deepEqual(Object.keys(local.data).filter((key) => key.includes("istory")), []);
  await saveConnection(pat(A, undefined), "dp_token-old2");
  assert.deepEqual(await shownHistory({[A]: ""}), {});
});

test("history kept by name before correspondence is never shown, and ages out with the bound", async () => {
  await reset();
  // As the earlier 1.0.19 candidate kept it: by the account's name.
  local.data[`history@${A}#Pat`] = {server: A, account: "Pat", at: 1, rows: [job("legacy", 1)]};
  await saveConnection(pat(A, PAT1), "dp_token-pat1");
  assert.deepEqual(await shownHistory({[A]: PAT1}), {});
  await saveConnection(saved(C), "dp_token-c");
  for (const server of [B, C, A]) {
    listing(server, [job(`${server}-x`, 1)]);
    await forgetConnection(false, server);
  }
  assert.equal(`history@${A}#Pat` in local.data, false, "the oldest kept, so the first to go");
  assert.deepEqual([B, C].map((server) => historyKey(server, XZ) in local.data), [true, true]);
  assert.equal(historyKey(A, PAT1) in local.data, true);
});

test("Add server signed in as another account replaces the connection: the outgoing account's state goes with it", async () => {
  await reset();
  await saveConnection(pat(A, PAT1), "dp_token-pat1");
  listing(A, [job("p1", 3), job("p2", 4, "processing")]);
  session.data[`jobsCursor@${A}`] = 4;
  session.data[`queueShown@${A}`] = ["p2"];
  session.data[`jobsNotified@${A}`] = ["dp:p1:completed"];
  await markCleared([{server: A, id: "p1", cursor: 3}]);
  session.data["focusServer"] = A;
  session.data["focusJob"] = "p2";
  // No Disconnect first: the popup's Add server, for an address already saved (pairing.connected).
  await saveConnection(pat(A, PAT2), "dp_token-pat2");
  for (const name of ["jobs", "jobsCursor", "queueShown", "jobsNotified", "jobsCleared"]) {
    assert.equal(`${name}@${A}` in session.data, false, `${name} of the outgoing account`);
  }
  assert.equal(Object.keys(local.data).some((key) => key.startsWith("cleared") && key.includes(A)), false);
  assert.equal("focusServer" in session.data, false);
  // The outgoing account's list kept as its own history only (less what it cleared), shown to no one else.
  assert.deepEqual(await shownHistory({[A]: PAT2}), {});
  assert.deepEqual((local.data[historyKey(A, PAT1)] as {rows: {id: string}[]}).rows.map((row) => row.id), ["p2"]);
  // A write still under way for the outgoing token writes nothing now.
  const {whileConnectedWith} = await import("../../src/shared/connection");
  assert.equal(await whileConnectedWith(A, "dp_token-pat1", async () => {
    session.data[`jobs@${A}`] = {stale: job("stale", 9)};
  }), false);
  assert.equal(`jobs@${A}` in session.data, false);
});

test("no connection saved at the address: what is still kept there is no one's, and is shown to nobody", async () => {
  for (const correspondence of [PAT1, PAT2, undefined]) {
    await reset();
    await forgetConnection(false, A);
    // What a removal cut short leaves behind (the background script ended in the middle, or a popup before 1.0.22).
    listing(A, [job("p1", 3, "processing")]);
    for (const name of ["jobsCursor", "jobsNotified", "reach", "capabilities", "queueShown"]) session.data[`${name}@${A}`] = ["p1"];
    local.data[`jobsCleared@${A}`] = {p0: 1};
    listing(B, [job("b1", 1)]);
    await saveConnection(pat(A, correspondence), "dp_token-next");
    assert.deepEqual([...Object.keys(session.data), ...Object.keys(local.data)].filter((key) => key.endsWith(`@${A}`)), []);
    assert.deepEqual(Object.keys(session.data[`jobs@${B}`] as object), ["b1"], "another server's own is untouched");
    await forgetConnection(false, A);
    assert.equal(Object.keys(local.data).some((key) => key.startsWith(`accountHistory@${A}`)), false, "nor kept as anyone's history");
  }
});

test("renewed as the same account, the connection keeps its state; unverifiable, it is taken as another", async () => {
  await reset();
  await saveConnection(pat(A, PAT1), "dp_token-pat1");
  listing(A, [job("p1", 3)]);
  await saveConnection({...pat(A, PAT1), account: "Pat renamed"}, "dp_token-pat1-renewed");
  assert.deepEqual(Object.keys(session.data[`jobs@${A}`] as object), ["p1"]);
  assert.equal(historyKey(A, PAT1) in local.data, false, "nothing left, so nothing kept as history");
  // An older DownloadPulse cannot say whose the new token is: the outgoing state goes, never shown on.
  await saveConnection(pat(A, undefined), "dp_token-old");
  assert.equal(`jobs@${A}` in session.data, false);
  await saveConnection(pat(A, undefined), "dp_token-old2");
  assert.equal(`jobs@${A}` in session.data, false);
});

test("a connection saved without its correspondence learns it from its own token's session", async () => {
  await reset();
  const {reconcileCorrespondence, connections} = await import("../../src/shared/connection");
  await saveConnection(pat(A, undefined), "dp_token-pat1");          // saved by an earlier build
  assert.equal(await reconcileCorrespondence(A, "dp_token-stale", PAT2), false, "a replaced connection's answer: nothing");
  assert.equal((await connections())[A]!.correspondence, undefined);
  await reconcileCorrespondence(A, "dp_token-pat1", PAT1);
  assert.equal((await connections())[A]!.correspondence, PAT1);
  // Learnt, it is kept and restored by it.
  listing(A, [job("p1", 3)]);
  await forgetConnection(false, A);
  await saveConnection(pat(A, PAT1), "dp_token-pat1b");
  assert.deepEqual((await shownHistory({[A]: PAT1}))[A]!.map((row) => row.id), ["p1"]);
});

// The secondary Gate 9 review (2026-12-16): a backup restored there keeps the browser's token working
// (services/backup.py scrubs trust only) while a backup from before correspondence gives its account a
// new one; a DownloadPulse rolled back names none. Each session answer reconciles the held value,
// through the connection's own session read (``capabilities``, as the popup's refresh does).
test("the held correspondence follows what the same token's session answer establishes, never a cached or another one", async () => {
  const {capabilities, connections} = await import("../../src/shared/connection");
  const real = globalThis.fetch;
  let answer: () => Response = () => new Response(null, {status: 503});
  globalThis.fetch = (async (input: RequestInfo | URL) => new URL(String(input)).pathname === "/api/browser/v1/session"
    ? answer() : new Response(null, {status: 404})) as typeof fetch;
  const sessionAnswer = (correspondence?: string, capability = true) => () => Response.json({protocol: "downloadpulse.browser/1",
    token: {id: "t", label: "L"}, account: {display_name: "Pat", ...(correspondence ? {correspondence} : {})},
    capabilities: capability ? {account_correspondence: 1} : {}});
  const read = async (token: string) => {
    delete session.data[`capabilities@${B}`];               // asked again, as with nothing kept
    return capabilities(B, token).then(() => true, () => false);
  };
  const held = async () => (await connections())[B]!;
  const previous = async () => (await shownHistory({[B]: PAT1}))[B]?.map((row) => row.id);
  try {
    // The same value: nothing changes; history under it stays restorable.
    await reset();
    await saveConnection(pat(B, PAT1), "dp_token-1");
    listing(B, [job("p1", 3)]);
    await forgetConnection(false, B);
    await saveConnection(pat(B, PAT1), "dp_token-2");
    answer = sessionAnswer(PAT1);
    assert.equal(await read("dp_token-2"), true);
    assert.equal((await held()).correspondence, PAT1);
    assert.deepEqual(await previous(), ["p1"]);
    // Unavailable (a 503; only that failure is exercised here, not a refused token): no evidence of
    // anything; unchanged.
    answer = () => new Response(null, {status: 503});
    assert.equal(await read("dp_token-2"), false);
    assert.equal((await held()).correspondence, PAT1);
    // Restored from a backup from before correspondence: the same token, another value. Never adopted:
    // the held one dropped, the connection withheld -- no history shown, kept, or learnt -- until paired again.
    answer = sessionAnswer(PAT2);
    assert.equal(await read("dp_token-2"), true);
    assert.deepEqual([(await held()).correspondence, (await held()).correspondenceWithheld], [undefined, true]);
    assert.deepEqual(await shownHistory({[B]: (await held()).correspondence ?? ""}), {});
    assert.equal(await read("dp_token-2"), true);
    answer = sessionAnswer(PAT1);
    assert.equal(await read("dp_token-2"), true);
    assert.deepEqual([(await held()).correspondence, (await held()).correspondenceWithheld], [undefined, true], "withheld still");
    listing(B, [job("w1", 4)]);
    await forgetConnection(false, B);
    assert.deepEqual((local.data[historyKey(B, PAT1)] as {rows: {id: string}[]}).rows.map((row) => row.id), ["p1"],
      "nothing of the withheld connection is kept under any value");
    // Paired again: a new record, its correspondence from that pairing.
    await saveConnection(pat(B, PAT2), "dp_token-3");
    assert.deepEqual([(await held()).correspondence, (await held()).correspondenceWithheld], [PAT2, undefined]);

    // Rolled back to a DownloadPulse that names none (or names one without saying so): the cached
    // value is dropped, so nothing is restored through it; named again, it is learnt again.
    await reset();
    await saveConnection(pat(B, PAT1), "dp_token-1");
    listing(B, [job("p1", 3)]);
    await forgetConnection(false, B);
    await saveConnection(pat(B, PAT1), "dp_token-2");
    for (const older of [sessionAnswer(undefined, false), sessionAnswer(PAT1, false), sessionAnswer("not-a-correspondence")]) {
      await saveConnection(pat(B, PAT1), "dp_token-2");               // the same account renewed: held again
      answer = older;
      assert.equal(await read("dp_token-2"), true);
      assert.equal((await held()).correspondence, undefined);
      assert.equal((await held()).correspondenceWithheld, undefined);
      assert.deepEqual(await shownHistory({[B]: (await held()).correspondence ?? ""}), {});
    }
    answer = sessionAnswer(PAT1);
    assert.equal(await read("dp_token-2"), true);
    assert.equal((await held()).correspondence, PAT1);
    assert.deepEqual(await previous(), ["p1"]);
    // An answer to a token the connection no longer holds changes nothing.
    answer = sessionAnswer(PAT2);
    assert.equal(await read("dp_token-old"), true);
    assert.equal((await held()).correspondence, PAT1);
  } finally {
    globalThis.fetch = real;
  }
});

test("a listing read before the connection was renewed as another account notifies nothing, and marks nothing seen", async () => {
  // The monitor's own poll (monitor.ts ``pollServer``), its listing held until the renewal is done.
  const {wake} = await import("../../src/background/monitor");
  const real = globalThis.fetch;
  let answer: () => void = () => undefined;
  let asked = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (new URL(String(input)).pathname !== "/api/browser/v1/jobs") return new Response(null, {status: 404});
    asked++;
    await new Promise<void>((resolve) => { answer = resolve; });
    return Response.json({jobs: [job("p1", 5)], next_cursor: 5, more: false});
  }) as typeof fetch;
  try {
    for (const renewed of [true, false]) {
      await reset();
      await forgetConnection(false, A);                      // B alone: a server elsewhere notifies a finished download
      await saveConnection(pat(B, PAT1), "dp_token-pat1");
      listing(B, [job("p1", 3, "processing")]);
      created.length = 0;
      const before = asked;
      wake();
      while (asked === before) await new Promise((resolve) => setTimeout(resolve, 1));
      if (renewed) await saveConnection(pat(B, PAT2), "dp_token-pat2");
      answer();
      for (let wait = 0; wait < 50 && !created.length; wait++) await new Promise((resolve) => setTimeout(resolve, 5));
      if (renewed) {
        assert.deepEqual(created, [], "nothing of the outgoing account's download is shown");
        assert.equal(`jobsNotified@${B}` in session.data, false);
      } else {
        assert.deepEqual(created, ["dp:p1:completed"], "the same listing, still connected, notifies (the oracle discriminates)");
      }
      for (let wait = 0; wait < 20; wait++) await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    globalThis.fetch = real;
  }
});
