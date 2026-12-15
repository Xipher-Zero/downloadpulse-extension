// SPDX-License-Identifier: GPL-2.0-or-later
// AUDIT-1.0.16 AC-01 (G9-R F1): DownloadPulse holding this connection's trust at another epoch (an
// upgrade this browser never completed) is named as a failed secure connection -- "connect again" --
// and nothing is sent: never "unreachable", never a plaintext fallback.
import {installIndexedDb} from "./idb-shim";
import {test} from "node:test";
import assert from "node:assert/strict";
import {answerInput, proveIdentity, ServerError, type InputChallenge} from "../../src/shared/server";
import {identityProof, keepTrust, tokenDigest, type Trust} from "../../src/shared/trust";
import vectors from "./trust-vectors.json";

installIndexedDb();

const ORIGIN = "http://127.0.0.1:8096";
const TOKEN = "dp_epoch-mismatch-token";
const OTHER_EPOCH = "E".repeat(22);

async function kept(): Promise<Trust> {
  const root = await crypto.subtle.importKey("raw", Uint8Array.from(Buffer.from(vectors.root_hex, "hex")), "HKDF", false,
    ["deriveBits", "deriveKey"]);
  const trust: Trust = {tokenDigest: await tokenDigest(TOKEN), tokenId: vectors.token_id, epoch: vectors.epoch, root};
  await keepTrust(ORIGIN, trust);
  return trust;
}

async function answering(epoch: (own: string) => string, trust: Trust, run: () => Promise<unknown>) {
  const sent: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    sent.push(path);
    if (path === "/api/browser/v1/identity") {
      const nonce = (JSON.parse(String(init?.body)) as {nonce: string}).nonce;
      // A proof DownloadPulse would give at its own epoch (here: the same key, named at that epoch).
      return Response.json({identity: 2, epoch: epoch(trust.epoch), proof: await identityProof(trust, ORIGIN, nonce)});
    }
    return Response.json({}, {status: 500});
  };
  try {
    return {outcome: await run().then((value) => value, (error: unknown) => error), sent};
  } finally {
    globalThis.fetch = real;
  }
}

test("an epoch DownloadPulse holds that this browser does not: trust_failed, and only the identity check is sent", async () => {
  const trust = await kept();
  const {outcome, sent} = await answering(() => OTHER_EPOCH, trust, () => proveIdentity(ORIGIN, TOKEN, true));
  assert.ok(outcome instanceof ServerError && outcome.failure === "trust_failed", String(outcome));
  assert.deepEqual(sent, ["/api/browser/v1/identity"]);

  const challenge: InputChallenge = {id: "ch-1", generation: 1, subject: "s", reason: "auth_required", authority: "",
    methods: [{method: "username_password", fields: [{name: "username", required: true}, {name: "password", required: true}]}],
    facts: [], recipient: "https://files.example.com", binding: ""};
  const answer = await answering(() => OTHER_EPOCH, trust, () => answerInput(ORIGIN, TOKEN, "job_1", challenge,
    "username_password", {username: "u-sentinel", password: "p-sentinel"}));
  assert.equal(answer.sent.some((path) => path.endsWith("/input") || path.endsWith("/trust/nonce")), false, answer.sent.join(","));
});

test("control: the same proof at this browser's own epoch proves the connection", async () => {
  const trust = await kept();
  const {outcome} = await answering((own) => own, trust, () => proveIdentity(ORIGIN, TOKEN, true));
  assert.equal(outcome, true);
});

test("a connection this browser never secured, which DownloadPulse holds secured: trust_failed, nothing else sent (NF-1)", async () => {
  const {rememberIdentity} = await import("../../src/shared/identity");
  const origin = "http://127.0.0.1:8097", held = "dp_never-secured-token";
  await rememberIdentity(origin, held, "tok-never-secured");
  const sent: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    sent.push(new URL(String(input)).pathname);
    return Response.json({identity: 2, epoch: OTHER_EPOCH, proof: "P".repeat(43)});
  };
  try {
    await assert.rejects(proveIdentity(origin, held, true),
      (error: unknown) => error instanceof ServerError && error.failure === "trust_failed");
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(sent, ["/api/browser/v1/identity"]);
});

test("a secured connection answered with a proof that is not its trust key's, at its own epoch: trust_failed, not unreachable", async () => {
  const trust = await kept();
  const real = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    sent.push(new URL(String(input)).pathname);
    return Response.json({identity: 2, epoch: trust.epoch, proof: "P".repeat(43)});
  };
  try {
    await assert.rejects(proveIdentity(ORIGIN, TOKEN, true),
      (error: unknown) => error instanceof ServerError && error.failure === "trust_failed");
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(sent, ["/api/browser/v1/identity"]);
});

test("control: a secured connection whose DownloadPulse does not answer at all is unreachable", async () => {
  await kept();
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  try {
    await assert.rejects(proveIdentity(ORIGIN, TOKEN, true),
      (error: unknown) => error instanceof ServerError && error.failure === "unreachable");
  } finally {
    globalThis.fetch = real;
  }
});
