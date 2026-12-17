// SPDX-License-Identifier: GPL-2.0-or-later
// AUDIT-1.0.17 N5 (1.0.20 C5): every refusal is read by one reader (``refusalOf``), the V6-1 reading --
// DownloadPulse's own ``{detail: {code, retryable}}`` first, then a secured connection's refusal with its code
// at the top level (``{detail: "…", code}``, DownloadPulse's DisplayError). Proven at each reader that read it
// otherwise: the sign-in answer, the sealed step's nonce (submission, links intent, sign-in answer), the links
// intent and the playlist choice. Each response is DownloadPulse's own envelope (core ``api/errors.py``
// DisplayError, ``browser_routes._secured``), or one that is not DownloadPulse's (the negative controls).
import {installIndexedDb} from "./idb-shim";
import {test} from "node:test";
import assert from "node:assert/strict";
import {answerInput, chooseEntries, linksIntent, refusalOf, ServerError, submitJob, type InputChallenge} from "../../src/shared/server";
import {identityProof as trustProof, keepTrust, tokenDigest, type Trust} from "../../src/shared/trust";
import vectors from "./trust-vectors.json";

installIndexedDb();

const ORIGIN = "http://127.0.0.1:8095";
// Not secured: DownloadPulse over HTTPS, holding no secured connection here (as the V6-1 test's).
const PLAIN = "https://dp.example.net";
const TOKEN = "dp_refusal-readers-token";
const CHALLENGE: InputChallenge = {id: "ch-1", generation: 1, subject: "s", reason: "auth_required", authority: "",
  methods: [{method: "username_password", fields: [{name: "username", required: true}, {name: "password", required: true}]}],
  facts: [], recipient: "https://files.example.com", binding: ""};

// DownloadPulse's own envelopes (core DisplayError: {detail: text, code, params}; ExternalRefused: nested).
const LOST = {status: 409, body: {detail: "DownloadPulse no longer holds this browser's secure connection. Secure it again in the extension.",
  code: "browser.trust.lost", params: {}}};
const BUSY = {status: 503, body: {detail: "DownloadPulse can't check this browser's secure connection right now. Try again shortly.",
  code: "browser.trust.busy", params: {}}};
const FORBIDDEN = {status: 403, body: {detail: "Forbidden", code: "auth.forbidden", params: {}}};
type Answer = {status: number; body: unknown} | {status: number; text: string};

test("one reading: nested first, then the secured connection's top-level code; anything else failed", () => {
  // DownloadPulse's own refusal, nested: its code and retryable, as before.
  assert.deepEqual(refusalOf({detail: {code: "input_stale", retryable: false}}), {code: "input_stale", retryable: false});
  assert.deepEqual(refusalOf({detail: {code: "client_job_limit", retryable: true}}), {code: "client_job_limit", retryable: true});
  // Nested wins over a top-level code beside it.
  assert.deepEqual(refusalOf({detail: {code: "input_not_pending"}, code: "browser.trust.lost"}), {code: "input_not_pending", retryable: false});
  // The top level: trust lost is not secured; busy may go again; every other code failed, never retried.
  assert.deepEqual(refusalOf(LOST.body), {code: "not_secured", retryable: false});
  assert.deepEqual(refusalOf(BUSY.body), {code: "failed", retryable: true});
  assert.deepEqual(refusalOf(FORBIDDEN.body), {code: "failed", retryable: false});
  assert.deepEqual(refusalOf({detail: "Bad", code: "auth_input.too_large", params: {}}), {code: "failed", retryable: false});
  // Not DownloadPulse's, or not a refusal: failed. A validation list (FastAPI 422), null, text, a list, a
  // nested code that is not text, a retryable that is not exactly true.
  for (const body of [{detail: [{loc: ["body"], msg: "x", type: "missing"}]}, null, undefined, "browser.trust.lost", [LOST.body],
    {detail: null}, {detail: {code: 7, retryable: true}}, {code: ["browser.trust.lost"]}]) {
    const read = refusalOf(body);
    assert.equal(read.code, "failed", JSON.stringify(body));
  }
  assert.deepEqual(refusalOf({detail: {code: "x", retryable: "true"}}), {code: "x", retryable: false});
  assert.deepEqual(refusalOf({detail: {code: 7, retryable: true}}), {code: "failed", retryable: true});
});

async function secured(): Promise<Trust> {
  const root = await crypto.subtle.importKey("raw", Uint8Array.from(Buffer.from(vectors.root_hex, "hex")), "HKDF", false,
    ["deriveBits", "deriveKey"]);
  const trust: Trust = {tokenDigest: await tokenDigest(TOKEN), tokenId: vectors.token_id, epoch: vectors.epoch, root};
  await keepTrust(ORIGIN, trust);
  return trust;
}

const respond = (answer: Answer) => "text" in answer
  ? new Response(answer.text, {status: answer.status, headers: {"Content-Type": "text/html"}})
  : new Response(JSON.stringify(answer.body), {status: answer.status, headers: {"Content-Type": "application/json"}});

/** A secured DownloadPulse on this computer: it proves itself (v2); ``nonce`` and ``route`` answer as given. */
async function against<T>(trust: Trust | null, answers: {nonce?: Answer; route?: Answer}, call: () => Promise<T>):
  Promise<{result: T | {threw: string}; sent: string[]}> {
  const sent: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/browser/v1/identity") {
      if (!trust) return Response.json({identity: 1});
      const nonce = (JSON.parse(String(init?.body)) as {nonce: string}).nonce;
      return Response.json({identity: 2, epoch: trust.epoch, proof: await trustProof(trust, ORIGIN, nonce)});
    }
    if (path === "/api/browser/v1/trust/nonce") {
      sent.push("nonce");
      return answers.nonce ? respond(answers.nonce) : Response.json({nonce: "N".repeat(22)});
    }
    sent.push(`${init?.method ?? "GET"} ${path}`);
    return respond(answers.route ?? {status: 500, text: "unexpected"});
  };
  try {
    return {result: await call(), sent};
  } catch (error) {
    return {result: {threw: error instanceof ServerError ? `${error.failure}${error.retryable ? "+retryable" : ""}` : String(error)}, sent};
  } finally {
    globalThis.fetch = real;
  }
}

const INPUT = "POST /api/browser/v1/jobs/job_1/input";
const answer = () => answerInput(ORIGIN, TOKEN, "job_1", CHALLENGE, "username_password", {username: "u-sentinel", password: "p-sentinel"});

test("D1 the sign-in answer: trust lost is insecure (secure it again), busy failed and sent once; nested as before", async () => {
  const trust = await secured();
  for (const [route, outcome] of [[LOST, "insecure"], [BUSY, "failed"], [FORBIDDEN, "failed"],
    [{status: 409, body: {detail: {code: "input_stale", retryable: false}}}, "input_stale"],
    [{status: 502, text: "<html>Bad Gateway</html>"}, "failed"]] as const) {
    const {result, sent} = await against(trust, {route}, answer);
    assert.equal(result, outcome, JSON.stringify(route));
    // The answer went once: never sent again by itself.
    assert.deepEqual(sent, ["nonce", INPUT], JSON.stringify(route));
  }
});

test("D2 the sign-in answer's nonce: trust lost is insecure, nothing sent; busy failed, nothing sent", async () => {
  const trust = await secured();
  let {result, sent} = await against(trust, {nonce: LOST}, answer);
  assert.equal(result, "insecure");
  assert.deepEqual(sent, ["nonce"]);
  ({result, sent} = await against(trust, {nonce: BUSY}, answer));
  assert.deepEqual(result, {threw: "failed+retryable"});
  assert.deepEqual(sent, ["nonce"]);
});

const SOURCE = {kind: "links" as const, links: ["https://files.example/a.bin"]};
const submit = () => submitJob(ORIGIN, TOKEN, "key-1", SOURCE);

test("D2 a sealed submission refused at its nonce: as at the submission (V6-1) -- lost not secured, busy may go again", async () => {
  const trust = await secured();
  let {result, sent} = await against(trust, {nonce: LOST}, submit);
  assert.deepEqual(result, {ok: false, code: "not_secured", retryable: false});
  assert.deepEqual(sent, ["nonce"]);
  ({result, sent} = await against(trust, {nonce: BUSY}, submit));
  assert.deepEqual(result, {ok: false, code: "failed", retryable: true});
  assert.deepEqual(sent, ["nonce"]);
  // Any other refusal of the nonce stays not secured, as before; not DownloadPulse's too.
  for (const nonce of [FORBIDDEN, {status: 500, text: "Internal Server Error"}] as Answer[]) {
    ({result, sent} = await against(trust, {nonce}, submit));
    assert.deepEqual(result, {ok: false, code: "not_secured", retryable: false}, JSON.stringify(nonce));
    assert.deepEqual(sent, ["nonce"]);
  }
  // V6-1 at the submission itself, unchanged through the one reader.
  ({result} = await against(trust, {route: BUSY}, submit));
  assert.deepEqual(result, {ok: false, code: "failed", retryable: true});
  ({result} = await against(trust, {route: {status: 409, body: {detail: {code: "client_job_limit", retryable: true}}}}, submit));
  assert.deepEqual(result, {ok: false, code: "client_job_limit", retryable: true});
});

const intent = (origin = ORIGIN) => linksIntent(origin, TOKEN, ["https://files.example/a.bin"]);
const INTENT = "POST /api/browser/v1/links/intent";

test("D3 the links intent: trust lost is not secured; busy and every other refusal failed; nothing taken as an answer", async () => {
  const trust = await secured();
  for (const [answers, threw, sent] of [
    [{route: LOST}, "not_secured", ["nonce", INTENT]], [{route: BUSY}, "failed", ["nonce", INTENT]],
    [{route: FORBIDDEN}, "failed", ["nonce", INTENT]], [{route: {status: 500, text: "Internal Server Error"}}, "failed", ["nonce", INTENT]],
    [{nonce: LOST}, "not_secured", ["nonce"]], [{nonce: BUSY}, "failed+retryable", ["nonce"]],
  ] as Array<[{nonce?: Answer; route?: Answer}, string, string[]]>) {
    const read = await against(trust, answers, () => intent());
    assert.deepEqual(read.result, {threw}, JSON.stringify(answers));
    assert.deepEqual(read.sent, sent, JSON.stringify(answers));
  }
  // Not secured (over HTTPS, no secured connection held): the same reading of the same envelope.
  const plain = await against(null, {route: LOST}, () => intent(PLAIN));
  assert.deepEqual(plain.result, {threw: "not_secured"});
});

test("L1 the playlist choice: nested codes as before; a top-level code that is not a trust code failed", async () => {
  const choose = () => chooseEntries(PLAIN, TOKEN, "job_1", "m-1", ["e-1"]);
  for (const [route, outcome] of [[{status: 409, body: {detail: {code: "selection_stale", retryable: false}}}, "selection_stale"],
    [FORBIDDEN, "failed"], [{status: 502, text: "<html>Bad Gateway</html>"}, "failed"]] as const) {
    const {result} = await against(null, {route}, choose);
    assert.equal(result, outcome, JSON.stringify(route));
  }
});
