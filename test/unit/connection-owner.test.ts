// SPDX-License-Identifier: GPL-2.0-or-later
// One writer of the saved connections (AUDIT-1.0.20 R2-D2): the background's script and a popup's, each its
// own bundle and its own ``chrome`` over one storage, as two contexts of one browser are. A context is
// stopped at any of its own storage calls, as the browser stops a popup that closes.
import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {installIndexedDb} from "./idb-shim";
import {CONSENT_VERSION} from "../../src/shared/consent";

type Any = any;   // eslint-disable-line @typescript-eslint/no-explicit-any
const pause = (): Promise<void> => new Promise((done) => setTimeout(done, 0));
const store = {local: {} as Record<string, Any>, session: {} as Record<string, Any>};
const ORIGIN = "chrome-extension://owner-test/", POPUP = ORIGIN + "popup/popup.html";

/** A context's ``chrome``: ``context.left`` storage calls and messages, and then it is gone. */
function browser(context: {left: number}, onMessage: Any[]): Any {
  const gate = async (): Promise<void> => { await pause(); if (context.left-- <= 0) await new Promise(() => undefined); };
  const area = (data: Record<string, Any>): Any => ({
    get: async (keys?: string | string[] | null) => {
      await gate();
      return keys == null ? structuredClone(data) : Object.fromEntries([keys].flat().filter((key) => key in data).map((key) => [key, structuredClone(data[key])]));
    },
    set: async (items: object) => { await gate(); Object.assign(data, structuredClone(items)); },
    remove: async (keys: string | string[]) => { await gate(); for (const key of [keys].flat()) delete data[key]; },
  });
  const event = (listeners: Any[] = []): Any => ({addListener: (listener: Any) => void listeners.push(listener)});
  return {
    storage: {local: area(store.local), session: area(store.session), onChanged: event()},
    runtime: {id: "owner-test", getURL: (path: string) => ORIGIN + path, onMessage: event(onMessage), onInstalled: event(), onStartup: event(),
      getPlatformInfo: async () => ({os: "linux"}),
      // Handed over, it is the background's: the sender's end is no longer its concern.
      sendMessage: async (message: Any) => { await gate(); const answer = await deliver(message, POPUP); if (context.left <= 0) await new Promise(() => undefined); return answer; }},
    permissions: {onAdded: event(), onRemoved: event(), contains: async () => false, remove: async () => false},
    alarms: {onAlarm: event(), create: async () => undefined, clear: async () => true},
    tabs: {query: async () => [], create: async () => ({}), sendMessage: async () => undefined}, cookies: {getAll: async () => []},
    i18n: {getMessage: (key: string) => key, getUILanguage: () => "en"}, notifications: {create: async () => undefined, onClicked: event()},
    action: {setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined},
  };
}

const listeners: Any[] = [], background = {left: Infinity}, popup = {left: Infinity};
const deliver = (message: Any, url: string): Promise<Any> => new Promise((resolve) => {
  if (!listeners.some((listener) => listener(message, {id: "owner-test", url}, resolve) === true)) resolve(undefined);
});
installIndexedDb();
let addresses = ["192.168.1.5"];
Object.assign(globalThis, {browser: {dns: {resolve: async () => ({addresses})}}, chrome: browser(background, listeners), popupChrome: browser(popup, [])});

const out = mkdtempSync(join(tmpdir(), "dp-ext-owner-"));
process.on("exit", () => rmSync(out, {recursive: true, force: true}));
const {build} = createRequire(join(process.cwd(), "package.json"))("esbuild") as Any;
const bundle = async (name: string, code: string, define: Record<string, string> = {}): Promise<string> => {
  await build({stdin: {contents: code, resolveDir: process.cwd(), loader: "ts"}, outfile: join(out, name), bundle: true, format: "esm", platform: "node", define});
  return pathToFileURL(join(out, name)).href;
};
const BG = await import(await bundle("bg.mjs", 'import "./src/background/index"; export * from "./src/shared/connection";')) as Any;
const PAGE = await import(await bundle("page.mjs", 'import {asExtensionPage} from "./src/shared/connection-change"; asExtensionPage();'
  + ' export * from "./src/shared/connection"; export * from "./src/shared/connection-change";', {chrome: "popupChrome"})) as Any;
/** Another background's owner, stopped with ``context``: the browser closed under it. */
const owner = await bundle("owner.mjs", 'export * from "./src/shared/connection";', {chrome: "stoppedChrome"});

const S = "http://nas.home.example.com:8080", T = "https://dp.example.net";
const saved = (server: string, who: string): Any => ({server, tokenId: `id-${who}`, label: "x", account: who, correspondence: `c-${who}`, plainHttp: true});
const STATE = ["jobs", "jobsCursor", "jobsNotified", "reach", "capabilities", "queueShown"];
const kept = (): string[] => [...Object.keys(store.session), ...Object.keys(store.local)].filter((key) => key.endsWith(`@${S}`));
async function aliceConnected(): Promise<void> {
  background.left = popup.left = Infinity;
  addresses = ["192.168.1.5"];
  for (const data of Object.values(store)) for (const key of Object.keys(data)) delete data[key];
  store.local["consent"] = {version: CONSENT_VERSION, deviceName: false, at: 1};
  await BG.saveConnection(saved(S, "alice"), "tok-alice");
  store.session[`jobs@${S}`] = {old: {id: "old", cursor: 9, submitted_at: null, display_name: "alice.bin", name: null, phase: "processing"}};
  for (const name of STATE.slice(1)) store.session[`${name}@${S}`] = name === "jobsCursor" ? 9 : name === "capabilities" ? {trust: true} : ["old"];
  store.local[`jobsCleared@${S}`] = {gone: 1};
}
const settled = async (): Promise<void> => { for (let turn = 0; turn < 60; turn++) await pause(); };

test("a popup that closes while a connection is removed interrupts nothing, and the next account starts with nothing", async () => {
  let removed = 0;
  for (const calls of [0, 1, 2, 3, Infinity]) {
    await aliceConnected();
    addresses = ["93.184.216.34"];                       // the name now leads across the internet: never usable
    popup.left = calls;
    void PAGE.changeConnection({change: "forget-insecure", server: S});
    await settled();
    if (calls === 0) {                                   // never asked: nothing half done either
      assert.ok(store.local["connections"][S]);
      continue;
    }
    removed += 1;
    assert.equal(S in store.local["connections"], false);
    assert.deepEqual(kept(), [], `closed after ${calls}`);
    assert.deepEqual(store.session["pairing"], {state: "failed", failure: "insecure_refused"});
    assert.deepEqual(store.local[`accountHistory@${S}#c-alice`].rows.map((row: Any) => row.id), ["old"], "alice's own history");
    addresses = ["192.168.1.5"];
    await BG.saveConnection(saved(S, "bob"), "tok-bob");
    assert.deepEqual(kept(), []);
    await BG.forgetConnection(false, S);
    assert.equal(`accountHistory@${S}#c-bob` in store.local, false, "nothing of alice's becomes bob's history");
  }
  assert.equal(removed, 4);
});

test("a removal the browser itself cut short leaves nothing to the next connection there, whoever's it is", async () => {
  let left = 0;
  for (let calls = 0; calls < 30; calls++) {
    for (const next of ["bob", "alice"]) {
      await aliceConnected();
      const context = {left: Infinity};
      Object.assign(globalThis, {stoppedChrome: browser(context, [])});
      const stopped = await import(`${owner}?${calls}${next}`) as Any;
      context.left = calls;
      void stopped.forgetConnection(false, S);
      await settled();
      if (store.local["connections"][S]) continue;        // cut before anything was removed: still alice's
      if (`jobs@${S}` in store.session) left += 1;
      const history = structuredClone(store.local[`accountHistory@${S}#c-alice`]);
      await BG.saveConnection(saved(S, next), `tok-${next}-2`);
      assert.deepEqual(kept(), [], `cut after ${calls}, then ${next}`);
      assert.deepEqual(store.local[`accountHistory@${S}#c-alice`], history);
    }
  }
  assert.ok(left >= 2, "the control: some cuts did leave alice's list behind");
});

test("a popup writes no connection itself, and a web page's script may ask for no change", async () => {
  await aliceConnected();
  await BG.saveConnection(saved(T, "alice"), "tok-t");
  const before = structuredClone(store);
  for (const [name, ...given] of [["saveConnection", saved(T, "bob"), "tok"], ["forgetConnection", false, S], ["forgetInsecure", S],
    ["choosePlainHttp", S, "id-alice"], ["setServerOrder", [T, S]], ["setDefaultServer", T], ["renameServer", S, "Home"],
    ["setNotify", S, "failed", true], ["upgradeConnections"], ["whileConnectedWith", S, "tok-alice", async () => undefined]] as Any[]) {
    await assert.rejects(PAGE[name](...given), /Only the background/, name);
  }
  for (const change of [{change: "order", order: [T, S]}, {change: "default", server: T}, {change: "forget-insecure", server: S}]) {
    assert.equal(await deliver({type: "dp-connection", ...change}, "https://page.example/"), undefined);
  }
  // Not exactly a change: nothing.
  for (const change of [{}, {change: "order", order: [T, 7]}, {change: "default"}, {change: "notify", server: S, kind: "all", on: true},
    {change: "plain-http", server: S}, {change: "saveConnection", server: S}]) {
    assert.deepEqual(await deliver({type: "dp-connection", ...change}, POPUP), {});
  }
  await settled();
  assert.deepEqual(store, before);
});

test("the popup's changes take turns with the background's: none is lost, none brings a removed connection back", async () => {
  await aliceConnected();
  await BG.saveConnection(saved(T, "alice"), "tok-t");
  const ask = PAGE.changeConnection;
  const [,,,, renamed] = await Promise.all([ask({change: "order", order: [T, S]}), ask({change: "default", server: T}),
    ask({change: "notify", server: S, kind: "failed", on: true}), ask({change: "notify", server: T, kind: "completed", on: false}),
    ask({change: "rename", server: S, name: "Home"}), BG.reconcileCorrespondence(T, "tok-t", "c-other")]);
  assert.deepEqual(renamed, {problem: null});
  assert.deepEqual(await ask({change: "rename", server: T, name: "home"}), {problem: "duplicate"});
  assert.deepEqual((await PAGE.servers()).map((item: Any) => [item.server, item.name, item.isDefault]), [[T, "dp.example.net", true], [S, "Home", false]]);
  const notify = await PAGE.everyNotify();
  assert.deepEqual([notify[S].failed, notify[T].completed], [true, false]);
  assert.equal(store.local["connections"][T].correspondenceWithheld, true);
  // Plain HTTP chosen while the background removes it, or for a connection replaced since it was shown.
  delete store.local["connections"][S].plainHttp;
  await Promise.all([BG.forgetConnection(false, S), ask({change: "plain-http", server: S, tokenId: "id-alice"})]);
  assert.deepEqual(Object.keys(store.local["connections"]), [T]);
  const {plainHttp: _unset, ...unchosen} = saved(S, "bob");
  await BG.saveConnection(unchosen, "tok-bob");
  await ask({change: "plain-http", server: S, tokenId: "id-alice"});
  assert.equal(store.local["connections"][S].plainHttp, undefined);
  await ask({change: "plain-http", server: S, tokenId: "id-bob"});
  assert.equal(store.local["connections"][S].plainHttp, true);
});

test("an insecure connection is judged again by the background: a name that is private after all is kept", async () => {
  await aliceConnected();
  await PAGE.changeConnection({change: "forget-insecure", server: S});
  assert.ok(store.local["connections"][S] && store.session[`jobs@${S}`]);
  assert.equal("pairing" in store.session, false);
});

test("a removal that keeps failing says its refusal once: the popup it redraws asks again, and nothing goes round", async () => {
  await aliceConnected();
  addresses = ["93.184.216.34"];
  const real = globalThis.indexedDB, {session} = (globalThis as Any).chrome.storage, set = session.set;
  let said = 0;
  session.set = async (items: Any) => { if ("pairing" in items) said += 1; return set(items); };
  Object.assign(globalThis, {indexedDB: {open: () => { throw new Error("refused"); }}});
  try { for (let ask = 0; ask < 3; ask++) await PAGE.changeConnection({change: "forget-insecure", server: S}); } finally {
    Object.assign(globalThis, {indexedDB: real});
    session.set = set;
  }
  assert.equal(said, 1);
  assert.ok(store.local["connections"][S], "nothing half removed");
  await PAGE.changeConnection({change: "forget-insecure", server: S});
  assert.deepEqual([S in store.local["connections"], kept()], [false, []]);
});

test("what a popup's read finds unfinished is finished by the background: page IDs, the first builds' connection", async () => {
  await aliceConnected();
  delete store.local["serverIds"];
  const [found] = await PAGE.servers();
  assert.ok(found.id);
  assert.equal(store.local["serverIds"][S], found.id);
  const {correspondence: _none, ...first} = saved(T, "alice");
  delete store.local["connections"];
  store.local["connection"] = {...first, token: "tok-first"};
  assert.deepEqual(Object.keys(await PAGE.connections()), [T]);
  assert.equal("connection" in store.local, false);
  assert.equal(await BG.token(T), "tok-first");
});
