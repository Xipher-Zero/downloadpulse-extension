// SPDX-License-Identifier: GPL-2.0-or-later
// A send's idempotency key (B7) covers what the send is -- its server, its source and the sign-in
// with it -- and never where its link's resource was asked for, which DownloadPulse also leaves out
// of the request's identity (AUDIT-1.0.17 R2-D2): only naming context.
import {test} from "node:test";
import assert from "node:assert/strict";

const data: Record<string, unknown> = {};
(globalThis as unknown as {chrome: unknown}).chrome = {storage: {session: {
  get: async (key: string) => (key in data ? {[key]: structuredClone(data[key])} : {}),
  set: async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items)),
}}};

const {keyFor} = await import("../../src/background/sent-keys");

const SERVER = "https://dp.example.net";
const LINK = "https://files.example/dl/4c4cb977?sig=signed";
const links = (extra: Record<string, unknown> = {}) => ({kind: "links" as const, links: [LINK], ...extra});
const cookie = {name: "SESSION", value: "throwaway", domain: "files.example", path: "/", secure: true, http_only: true,
  host_only: true, expires: null};

test("the same send with or without its naming context, or with another, is the same send", async () => {
  const alone = await keyFor(SERVER, links());
  const named = await keyFor(SERVER, links({resource_addresses: {[LINK]: "https://files.example/releases/a.tar.gz"}}));
  const other = await keyFor(SERVER, links({resource_addresses: {[LINK]: "https://mirror.example/a.tar.gz"}}));
  assert.equal(named.key, alone.key);
  assert.equal(other.key, alone.key);
  assert.equal(named.digest, alone.digest);
});

test("everything that is the send's identity still tells sends apart", async () => {
  const alone = await keyFor(SERVER, links());
  const differing = [
    await keyFor("https://other.example.net", links()),
    await keyFor(SERVER, {kind: "links", links: ["https://files.example/dl/other"]}),
    await keyFor(SERVER, links({acquisition_scopes: {[LINK]: "item"}})),
    await keyFor(SERVER, links({grouping: "individual"})),
    await keyFor(SERVER, links(), [cookie]),
  ];
  for (const found of differing) assert.notEqual(found.key, alone.key);
  assert.equal(new Set(differing.map((found) => found.key)).size, differing.length);
});
