// SPDX-License-Identifier: GPL-2.0-or-later
// AUDIT-1.0.16 AC-01 LI-A: on a secured connection the links-intent answer is DownloadPulse's
// authenticated answer to that very request -- bound to the request's own nonce AND the issued
// nonce its seal named. An answer bound to the header nonce alone (as one spliced from another
// sealed request would be), or with any other MAC, is no answer: the caller sends nothing.
import {installIndexedDb} from "./idb-shim";
import {test} from "node:test";
import assert from "node:assert/strict";
import {linksIntent, ServerError} from "../../src/shared/server";
import {answerMac, identityProof, keepTrust, tokenDigest, type Trust} from "../../src/shared/trust";
import vectors from "./trust-vectors.json";

installIndexedDb();

const ORIGIN = "http://127.0.0.1:8098";
const TOKEN = "dp_links-intent-auth-token";
const PATH = "/api/browser/v1/links/intent";
const LINKS = ["https://videos.example/watch?v=1"];
const INTENT = {members: 1, links: [], collections: []};

async function kept(): Promise<Trust> {
  const root = await crypto.subtle.importKey("raw", Uint8Array.from(Buffer.from(vectors.root_hex, "hex")), "HKDF", false,
    ["deriveBits", "deriveKey"]);
  const trust: Trust = {tokenDigest: await tokenDigest(TOKEN), tokenId: vectors.token_id, epoch: vectors.epoch, root};
  await keepTrust(ORIGIN, trust);
  return trust;
}

/** DownloadPulse on this computer, answering the intent with ``bind(own, issued)`` as the MAC's request nonce. */
async function asking(trust: Trust, bind: (own: string, issued: string) => string) {
  const issued = "I".repeat(22);
  const real = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/browser/v1/identity") {
      const nonce = (JSON.parse(String(init?.body)) as {nonce: string}).nonce;
      return Response.json({identity: 2, epoch: trust.epoch, proof: await identityProof(trust, ORIGIN, nonce)});
    }
    if (path === "/api/browser/v1/trust/nonce") return Response.json({nonce: issued, expires_in: 120});
    if (path === PATH) {
      const own = new Headers(init?.headers).get("X-DP-Nonce") ?? "";
      const sealed = (JSON.parse(String(init?.body)) as {sealed: {nonce: string}}).sealed;
      assert.equal(sealed.nonce, issued);
      const payload = JSON.stringify(INTENT);
      return Response.json({payload, auth: {v: 1, epoch: trust.epoch,
        mac: await answerMac(trust, "links.intent-answer", ORIGIN, bind(own, issued), `POST ${PATH}`, payload)}});
    }
    return Response.json({}, {status: 500});
  };
  try {
    return await linksIntent(ORIGIN, TOKEN, LINKS).then((value) => value, (error: unknown) => error);
  } finally {
    globalThis.fetch = real;
  }
}

test("control: the answer bound to this request's own and issued nonces is taken", async () => {
  const outcome = await asking(await kept(), (own, issued) => `${own}.${issued}`);
  assert.deepEqual(outcome, {members: 1, scoped: [], collections: []});
});

test("an answer bound to the header nonce alone (a spliced answer) is no answer", async () => {
  const outcome = await asking(await kept(), (own) => own);
  assert.ok(outcome instanceof ServerError && outcome.failure === "failed", String(outcome));
});

test("an answer bound to another sealed request's issued nonce is no answer", async () => {
  const outcome = await asking(await kept(), (own) => `${own}.${"J".repeat(22)}`);
  assert.ok(outcome instanceof ServerError && outcome.failure === "failed", String(outcome));
});
