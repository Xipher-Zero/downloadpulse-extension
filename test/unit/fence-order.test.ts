// SPDX-License-Identifier: GPL-2.0-or-later
// AUDIT-1.0.16 R2-5: the sign-in answer's request fence, proven by order rather than by timing.
// Every step of one answer is recorded -- each identity check, the nonce request, the fence, the
// send -- by a recording fetch; nothing in the background runs here, so every identity check
// recorded is this answer's own. The oracle (``fenceIsLast``) is shown to discriminate on a
// misplaced fence (the controlled negative) before it judges the real code.
import {installIndexedDb} from "./idb-shim";
import {test} from "node:test";
import assert from "node:assert/strict";
import {answerInput, type InputChallenge} from "../../src/shared/server";
import {identityProof as trustProof, keepTrust, tokenDigest, type Trust} from "../../src/shared/trust";
import vectors from "./trust-vectors.json";

installIndexedDb();

const ORIGIN = "http://127.0.0.1:8095";
const TOKEN = "dp_fence-order-token";
const CHALLENGE: InputChallenge = {id: "ch-1", generation: 1, subject: "s", reason: "auth_required", authority: "",
  methods: [{method: "username_password", fields: [{name: "username", required: true}, {name: "password", required: true}]}],
  facts: [], recipient: "https://files.example.com", binding: ""};

type Step = "identity" | "nonce" | "fence" | "send" | "other";

/** The oracle: the fence is asked exactly once, after every other step, and nothing but the send follows it. */
function fenceIsLast(log: Step[]): boolean {
  const at = log.indexOf("fence");
  if (at < 0 || log.lastIndexOf("fence") !== at) return false;
  const after = log.slice(at + 1);
  return log.slice(0, at).every((step) => step !== "send") && after.every((step) => step === "send") && after.length <= 1;
}

test("controlled negative: the oracle refuses a fence asked before the identity check or the nonce", () => {
  assert.equal(fenceIsLast(["identity", "identity", "nonce", "fence", "send"]), true);
  assert.equal(fenceIsLast(["identity", "nonce", "fence"]), true);                     // refused: nothing sent
  assert.equal(fenceIsLast(["fence", "identity", "nonce", "send"]), false);            // before the identity check
  assert.equal(fenceIsLast(["identity", "fence", "nonce", "send"]), false);            // before the nonce
  assert.equal(fenceIsLast(["identity", "nonce", "send", "fence"]), false);            // after the send
  assert.equal(fenceIsLast(["identity", "nonce", "send"]), false);                     // never asked
});

async function secured(): Promise<Trust> {
  const root = await crypto.subtle.importKey("raw", Uint8Array.from(Buffer.from(vectors.root_hex, "hex")), "HKDF", false,
    ["deriveBits", "deriveKey"]);
  const trust: Trust = {tokenDigest: await tokenDigest(TOKEN), tokenId: vectors.token_id, epoch: vectors.epoch, root};
  await keepTrust(ORIGIN, trust);
  return trust;
}

async function recorded(trust: Trust, fenceAnswer: (log: Step[]) => boolean): Promise<{outcome: string; log: Step[]}> {
  const log: Step[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/browser/v1/identity") {
      log.push("identity");
      const nonce = (JSON.parse(String(init?.body)) as {nonce: string}).nonce;
      const proof = await trustProof(trust, "http://127.0.0.1:8095", nonce);
      return Response.json({identity: 2, epoch: trust.epoch, proof});
    }
    if (path === "/api/browser/v1/trust/nonce") {
      log.push("nonce");
      return Response.json({nonce: "N".repeat(22)});
    }
    if (path.endsWith("/input") && init?.method === "POST") {
      log.push("send");
      return Response.json({}, {status: 500});
    }
    log.push("other");
    return new Response("{}", {status: 404});
  };
  try {
    const outcome = await answerInput(ORIGIN, TOKEN, "job_1", CHALLENGE, "username_password",
      {username: "provider-user-sentinel", password: "provider-password-sentinel"},
      async () => { log.push("fence"); return fenceAnswer(log); });
    return {outcome, log};
  } catch (error) {
    return {outcome: `threw:${(error as Error).message}`, log};
  } finally {
    globalThis.fetch = real;
  }
}

test("a re-paired connection is refused at the fence: after this answer's own identity checks and nonce, nothing sent", async () => {
  const trust = await secured();
  // The fence answers as the sign-in window's does once the connection holds another token.
  const {outcome, log} = await recorded(trust, () => false);
  assert.equal(fenceIsLast(log), true, log.join(","));
  assert.ok(log.includes("identity") && log.includes("nonce"), log.join(","));
  assert.equal(log.includes("send"), false);
  assert.notEqual(outcome, "accepted");
});

test("with the fence passing, the send follows it directly", async () => {
  const trust = await secured();
  const {log} = await recorded(trust, () => true);
  assert.equal(fenceIsLast(log), true, log.join(","));
  assert.equal(log.at(-1), "send");
});
