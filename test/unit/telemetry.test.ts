// SPDX-License-Identifier: GPL-2.0-or-later
// EC07 (1.0.17) live figures, AUDIT-1.0.15 Q02: the background never gives out an answer read with a
// token the server's connection no longer holds (connected again as another identity, or disconnected,
// while the read was on its way), and the popup takes a restarted background's answers although their
// numbers begin again, never an older answer of the same lifetime. Against an in-memory chrome.storage
// and IndexedDB, and a held fetch.
import {test} from "node:test";
import assert from "node:assert/strict";
import {replacesLive} from "../../src/popup/live-order";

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
(globalThis as unknown as {chrome: unknown}).chrome = {storage: {local, session},
  // monitor.ts (the listing telemetry.ts reads) registers its wake-up at load: never fired here.
  alarms: {onAlarm: {addListener: () => undefined}}};

const {saveConnection, forgetConnection} = await import("../../src/shared/connection");
const {stateKey} = await import("../../src/shared/server-state");
const {liveFigures} = await import("../../src/background/telemetry");

const SERVER = "http://127.0.0.1:8095";
const saved = {server: SERVER, tokenId: "t", label: "Brave on Linux", account: "xz"};

/** Each telemetry read, held until released: its token, and the release with that read's figures. */
const reads: {authorization: string | null; release: (id: string) => void}[] = [];
globalThis.fetch = async (_input, init) => {
  const authorization = new Headers(init?.headers).get("authorization");
  const id = await new Promise<string>((resolve) => reads.push({authorization, release: resolve}));
  return new Response(JSON.stringify({jobs: [{id, bytes_per_second: 1024}]}), {status: 200, headers: {"Content-Type": "application/json"}});
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const asked = async (count: number) => { while (reads.length < count) await settle(); };

async function connected(browserToken: string): Promise<void> {
  local.data["consent"] = {version: 4, deviceName: false, at: 1};
  await saveConnection(saved, browserToken);
  session.data[stateKey(SERVER, "capabilities")] = {telemetry: 1};
  session.data[stateKey(SERVER, "jobs")] = {job_1: {id: "job_1", reason: "downloading", phase: "processing"}};
}

test("an answer read with a token the connection no longer holds is never given out; the next read is the new token's", async () => {
  await connected("tok-a");
  const floor = () => new Promise((resolve) => setTimeout(resolve, 450));   // past the read floor, so it reads again
  // Token A's own answer, given while A is connected.
  const first = liveFigures(SERVER);
  await asked(1);
  assert.equal(reads[0]!.authorization, "Bearer tok-a");
  reads[0]!.release("read-with-tok-a");
  assert.deepEqual((await first)?.jobs.map((job) => job.id), ["read-with-tok-a"]);
  // Connected again as another identity while A's next read is on its way: neither that read's answer
  // nor A's earlier one is given out.
  await floor();
  const second = liveFigures(SERVER);
  await asked(2);
  assert.equal(reads[1]!.authorization, "Bearer tok-a");
  // As a pairing does (pairing.ts ``connected``): an account DownloadPulse names no correspondence
  // for leaves the outgoing one's state behind (AUDIT-1.0.17 R2-2), then the new connection's own
  // capabilities and listing are read.
  await connected("tok-b");
  reads[1]!.release("late-read-with-tok-a");
  assert.equal(await second, null);
  // Asked again at once (a new identity's pace): read with the new token, and its answer given.
  const third = liveFigures(SERVER);
  await asked(3);
  assert.equal(reads[2]!.authorization, "Bearer tok-b");
  reads[2]!.release("read-with-tok-b");
  assert.deepEqual((await third)?.jobs.map((job) => job.id), ["read-with-tok-b"]);
  // Disconnected while a read is on its way: nothing is given out, then or after.
  await floor();
  const fourth = liveFigures(SERVER);
  await asked(4);
  assert.equal(reads[3]!.authorization, "Bearer tok-b");
  await forgetConnection(false, SERVER);
  reads[3]!.release("read-before-disconnect");
  assert.equal(await fourth, null);
  assert.equal(await liveFigures(SERVER), null);
  assert.equal(reads.length, 4);                                  // and never asked again without a connection
});

test("the popup takes a restarted background's answer whatever its number, never an older one of the same lifetime", () => {
  const held = {epoch: "lifetime-1", seq: 40};
  assert.equal(replacesLive(undefined, {epoch: "lifetime-1", seq: 1}), true);
  assert.equal(replacesLive(held, {epoch: "lifetime-1", seq: 41}), true);
  assert.equal(replacesLive(held, {epoch: "lifetime-1", seq: 40}), false);   // the same answer again
  assert.equal(replacesLive(held, {epoch: "lifetime-1", seq: 39}), false);   // an older one, arriving late
  assert.equal(replacesLive(held, {epoch: "lifetime-2", seq: 1}), true);     // restarted: numbered from 1 again
});
