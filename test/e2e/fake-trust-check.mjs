// SPDX-License-Identifier: GPL-2.0-or-later
// Self-check of the fake DownloadPulse's secured connection (fake-trust.mjs, fake-downloadpulse.mjs),
// run before any browser spec relies on it: `node test/e2e/fake-trust-check.mjs`.
//  1. Its crypto against test/unit/trust-vectors.json (generated from the specification by
//     DownloadPulse's trust_vectors_generate.py, independent of either implementation).
//  2. Its routes, over HTTP, against a client written here as the extension's side would be: a secure
//     pairing and an upgrade complete only with the right MACs; sealed requests are opened only under
//     the right epoch, an issued unused nonce and the right AAD; answers carry the right MAC.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createCipheriv, createDecipheriv} from "node:crypto";
import {
  agree, answerMac, b64, canon, commitment, completionMac, hkdf, identifier, identityProof, keyMacs, newKeyPair,
  openSealed, privateKeyFromHex, releaseToken, sasNumbers, seal, sealAad, subkey, trustRoot, unb64, verifyKeyMacs,
} from "./fake-trust.mjs";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";

const V = JSON.parse(await readFile(new URL("../unit/trust-vectors.json", import.meta.url), "utf8"));
let checks = 0;
const ok = (label) => { checks += 1; console.log(`ok ${checks} - ${label}`); };

// ── 1. vectors ───────────────────────────────────────────────────────────────
{
  const dpPair = privateKeyFromHex(V.downloadpulse_private_hex);
  const extPair = privateKeyFromHex(V.extension_private_hex);
  assert.equal(commitment(V.downloadpulse_key, V.start_content), V.commitment);
  ok("commitment");
  const accept = agree(dpPair, V.downloadpulse_key, V.extension_key, {start: false, ownDevice: V.downloadpulse_device,
    peerDevice: V.extension_device, transaction: V.transaction});
  const start = agree(extPair, V.extension_key, V.downloadpulse_key, {start: true, ownDevice: V.extension_device,
    peerDevice: V.downloadpulse_device, transaction: V.transaction});
  assert.deepEqual(sasNumbers(accept), V.sas);
  assert.deepEqual(sasNumbers(start), V.sas);
  ok("decimal SAS, both sides");
  assert.deepEqual(keyMacs(accept, false), V.downloadpulse_mac);
  assert.deepEqual(keyMacs(start, true), V.extension_mac);
  assert.equal(verifyKeyMacs(accept, V.extension_mac, true), true);
  assert.equal(verifyKeyMacs(accept, V.downloadpulse_mac, true), false);          // its own MAC reflected
  assert.equal(verifyKeyMacs(accept, {...V.extension_mac, keys: V.downloadpulse_mac.keys}, true), false);
  assert.equal(verifyKeyMacs(accept, {...V.extension_mac, extra: 1}, true), false);
  ok("key MACs; a wrong or reflected MAC refused");
  const root = trustRoot(accept);
  assert.equal(root.toString("hex"), V.root_hex);
  ok("trust root");
  assert.deepEqual(releaseToken(root, V.transaction, V.origin, V.token_id, V.epoch, V.raw_token, unb64(V.token_release.iv, 12)),
    V.token_release);
  ok("token release");
  assert.equal(completionMac(root, V.transaction, V.origin, V.token_id, V.epoch, V.label, "pairing"), V.complete_pairing);
  assert.equal(completionMac(root, V.transaction, V.origin, V.token_id, V.epoch, V.label, "upgrade"), V.complete_upgrade);
  ok("completion MACs");
  assert.equal(identityProof(root, V.origin, V.token_id, V.epoch, V.nonce), V.identity_proof);
  ok("identity proof v2");
  assert.equal(answerMac(root, V.answer.kind, V.origin, V.token_id, V.epoch, V.nonce, V.answer.method_path, V.answer.payload),
    V.answer.mac);
  ok("answer MAC");
  const aad = canon(...V.seal.aad);
  assert.equal(openSealed(root, V.seal, aad).toString("utf8"), V.seal.plaintext);
  for (let index = 1; index < V.seal.aad.length; index++) {
    const altered = [...V.seal.aad];
    altered[index] += "x";
    assert.throws(() => openSealed(root, V.seal, canon(...altered)));
  }
  assert.throws(() => openSealed(trustRoot(start).fill(1), V.seal, aad));
  ok("the vector envelope opens; every altered AAD item, or another root, refused");
  // The vector's ciphertext, sealed again independently from its salt and IV: byte-identical.
  const cipher = createCipheriv("aes-256-gcm", hkdf(root, "DOWNLOADPULSE_BROWSER/1|seal", 32, unb64(V.seal.salt, 16)), unb64(V.seal.iv, 12));
  cipher.setAAD(aad);
  assert.equal(b64(Buffer.concat([cipher.update(V.seal.plaintext), cipher.final(), cipher.getAuthTag()])), V.seal.ct);
  ok("seal key derivation byte-identical");
}

// ── 2. routes ────────────────────────────────────────────────────────────────
const ORIGIN = "http://127.0.0.1:8095";
const dp = await fakeDownloadPulse({secure: true});
const base = `http://127.0.0.1:${dp.port}`;
const post = async (path, body, headers = {}) => {
  const response = await fetch(base + path, {method: "POST", headers: {"Content-Type": "application/json", ...headers},
    body: JSON.stringify(body)});
  return {status: response.status, body: await response.json()};
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const content = () => ({v: 1, method: "m.sas.v1", key_agreement_protocols: ["curve25519-hkdf-sha256"], hashes: ["sha256"],
  message_authentication_codes: ["hkdf-hmac-sha256.v2"], short_authentication_string: ["decimal"],
  transaction_id: identifier(), from_device: identifier()});
const AUTH = {Authorization: "Bearer dp_fake-token"};

/** An exchange as the extension runs it, up to the numbers: its agreement and the window's entry. */
async function begin(startPath, keyPath, extra, headers = {}) {
  const pair = newKeyPair();
  const start = content();
  const started = await post(startPath, {...extra, enroll: start}, headers);
  assert.equal(started.status, 200);
  const offer = started.body.enroll ?? started.body;
  const deviceCode = started.body.device_code;
  const keyed = await post(keyPath, deviceCode ? {device_code: deviceCode, key: pair.publicKey} : {key: pair.publicKey}, headers);
  assert.equal(keyed.status, 200);
  assert.equal(commitment(keyed.body.key, start), offer.commitment);
  const a = agree(pair.privateKey, pair.publicKey, keyed.body.key, {start: true, ownDevice: start.from_device,
    peerDevice: offer.from_device, transaction: start.transaction_id});
  const window = dp.windowPending().at(-1);
  assert.deepEqual(window.numbers, sasNumbers(a));
  return {a, deviceCode, window, start};
}

// A wrong MAC ends the exchange: it never completes, even with the right one after it.
{
  const {a, deviceCode} = await begin("/api/browser/v1/pairings", "/api/browser/v1/pairings/key", {client_name: "Check"});
  const wrong = keyMacs({...a, secret: Buffer.alloc(32, 7)}, true);
  assert.equal((await post("/api/browser/v1/pairings/confirm", {device_code: deviceCode, mac: wrong})).body.status, "failed");
  assert.equal((await post("/api/browser/v1/pairings/confirm", {device_code: deviceCode, mac: keyMacs(a, true)})).body.status, "failed");
  assert.equal(dp.windowPending().length, 0);
  ok("pairing: a wrong MAC fails the exchange, for good");
}

let trust;
{
  const {a, deviceCode, window, start} = await begin("/api/browser/v1/pairings", "/api/browser/v1/pairings/key", {client_name: "Check"});
  const mac = keyMacs(a, true);
  assert.equal((await post("/api/browser/v1/pairings/confirm", {device_code: deviceCode, mac})).body.status, "pending");
  assert.equal((await post("/api/browser/v1/pairings/poll", {device_code: deviceCode})).body.status, "expired");
  dp.windowAnswer(window.ref, true);
  await wait(2050);
  const done = (await post("/api/browser/v1/pairings/confirm", {device_code: deviceCode, mac})).body;
  assert.equal(done.status, "approved");
  assert.equal(verifyKeyMacs(a, done.mac, false), true);
  const root = trustRoot(a);
  assert.equal(done.complete, completionMac(root, start.transaction_id, ORIGIN, done.token_id, done.epoch, done.label, "pairing"));
  const decipher = createDecipheriv("aes-256-gcm", subkey(root, `token-release|${start.transaction_id}`), unb64(done.token.iv, 12));
  const ct = unb64(done.token.ct);
  decipher.setAAD(canon("dp-token-release-1", start.transaction_id, ORIGIN, done.token_id, done.epoch));
  decipher.setAuthTag(ct.subarray(ct.length - 16));
  assert.equal(Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]).toString(), "dp_fake-token");
  trust = {root, epoch: done.epoch, tokenId: done.token_id};
  ok("secure pairing: approved only after the window; DownloadPulse's MAC, completion and released token verify");
}

{
  const nonce = identifier();
  const id = (await post("/api/browser/v1/identity", {token_id: "tok-1", nonce, origin: ORIGIN})).body;
  assert.equal(id.identity, 2);
  assert.equal(id.epoch, trust.epoch);
  assert.equal(id.proof, identityProof(trust.root, ORIGIN, trust.tokenId, trust.epoch, nonce));
  const session = await (await fetch(`${base}/api/browser/v1/session`, {headers: AUTH})).json();
  assert.equal(session.capabilities.trust, 1);
  assert.equal(session.capabilities.secured, true);
  ok("identity v2 and the session's capabilities");
}

const issue = async () => (await post("/api/browser/v1/trust/nonce", {}, {...AUTH, "X-DP-Nonce": identifier()})).body.nonce;
const sealedBody = (body, op, nonce, path, resource = "", epoch = trust.epoch) => ({sealed: {v: 1, epoch, nonce,
  ...seal(trust.root, Buffer.from(JSON.stringify(body)), sealAad(op, ORIGIN, trust.tokenId, trust.epoch, nonce, path, resource)),
  ...(resource ? {resource} : {})}});
const verify = (answer, kind, bound, path) =>
  answer.auth?.v === 1 && answer.auth.epoch === trust.epoch
  && answer.auth.mac === answerMac(trust.root, kind, ORIGIN, trust.tokenId, trust.epoch, bound, path, answer.payload);

{
  const submission = {idempotency_key: "k1", source: {kind: "links", links: ["https://example.com/a.zip"]},
    cookies: [{name: "S", value: "v", domain: "example.com", path: "/", secure: true, http_only: true, host_only: true, expires: null}]};
  const issued = await issue();
  const own = identifier();
  const answer = await post("/api/browser/v1/jobs", sealedBody(submission, "jobs.submit", issued, "POST /api/browser/v1/jobs"),
    {...AUTH, "X-DP-Nonce": own});
  assert.equal(answer.status, 201);
  assert.equal(verify(answer.body, "jobs.submit-receipt", `${own}.${issued}`, "POST /api/browser/v1/jobs"), true);
  assert.equal(verify(answer.body, "jobs.submit-receipt", own, "POST /api/browser/v1/jobs"), false);
  assert.equal(JSON.parse(answer.body.payload).id, "job_1");
  assert.deepEqual(dp.state.jobs[0].body, submission);
  assert.deepEqual(dp.state.requests.at(-1).sent, ["sealed"]);
  assert.equal(dp.state.requests.at(-1).cookies, 1);
  ok("sealed submission opened; its receipt MAC'd to <own>.<issued>");

  const refusals = dp.state.trustRefusals.length;
  // The same envelope again (its nonce used), another epoch, another operation's AAD, another route's.
  const again = await post("/api/browser/v1/jobs", sealedBody({...submission, idempotency_key: "k2"}, "jobs.submit", issued,
    "POST /api/browser/v1/jobs"), {...AUTH, "X-DP-Nonce": identifier()});
  assert.equal(again.status, 400);
  const epoch = await issue();
  assert.equal((await post("/api/browser/v1/jobs", sealedBody(submission, "jobs.submit", epoch, "POST /api/browser/v1/jobs", "",
    identifier()), {...AUTH, "X-DP-Nonce": identifier()})).status, 400);
  const op = await issue();
  assert.equal((await post("/api/browser/v1/jobs", sealedBody(submission, "links.intent", op, "POST /api/browser/v1/jobs"),
    {...AUTH, "X-DP-Nonce": identifier()})).status, 400);
  // ... whose nonce, consumed by that refusal, is refused again even sealed rightly.
  assert.equal((await post("/api/browser/v1/jobs", sealedBody(submission, "jobs.submit", op, "POST /api/browser/v1/jobs"),
    {...AUTH, "X-DP-Nonce": identifier()})).status, 400);
  const route = await issue();
  assert.equal((await post("/api/browser/v1/jobs", sealedBody(submission, "jobs.submit", route, "POST /api/browser/v1/links/intent"),
    {...AUTH, "X-DP-Nonce": identifier()})).status, 400);
  // A nonce never issued.
  assert.equal((await post("/api/browser/v1/jobs", sealedBody(submission, "jobs.submit", identifier(), "POST /api/browser/v1/jobs"),
    {...AUTH, "X-DP-Nonce": identifier()})).status, 400);
  // Unsealed, from a secured connection; and with no request nonce.
  const plain = await post("/api/browser/v1/jobs", submission, {...AUTH, "X-DP-Nonce": identifier()});
  assert.equal(plain.status, 409);
  assert.equal(plain.body.code, "browser.trust.sealed_required");
  assert.equal((await post("/api/browser/v1/jobs", sealedBody(submission, "jobs.submit", await issue(), "POST /api/browser/v1/jobs"),
    AUTH)).body.code, "browser.trust.nonce_required");
  assert.equal(dp.state.jobs.length, 1);
  assert.equal(dp.state.trustRefusals.length, refusals + 8);
  ok("refused: a reused, consumed or unissued nonce, another epoch, another operation's or route's AAD, unsealed, no nonce");
}

{
  dp.state.submissionIntent = true;
  const issued = await issue();
  const own = identifier();
  const path = "POST /api/browser/v1/links/intent";
  const answer = await post("/api/browser/v1/links/intent", sealedBody({links: ["https://example.com/watch?v=1&list=2"]},
    "links.intent", issued, path), {...AUTH, "X-DP-Nonce": own});
  assert.equal(answer.status, 200);
  assert.equal(verify(answer.body, "links.intent-answer", `${own}.${issued}`, path), true);
  assert.equal(JSON.parse(answer.body.payload).links[0].index, 0);
  ok("sealed links intent; its answer MAC'd (LI-A)");

  dp.state.input = true;
  dp.awaitSignIn("job_1");
  const getNonce = identifier();
  const got = await (await fetch(`${base}/api/browser/v1/jobs/job_1/input`, {headers: {...AUTH, "X-DP-Nonce": getNonce}})).json();
  assert.equal(verify(got, "input-challenge", getNonce, "GET /api/browser/v1/jobs/job_1/input"), true);
  const challenge = JSON.parse(got.payload).challenge;
  const inputPath = "POST /api/browser/v1/jobs/job_1/input";
  const reply = {challenge_id: "ch-1", generation: 1, binding: challenge.binding, method: "username_password", username: "u", password: "p"};
  // Sealed to another question (its resource): refused, nothing taken.
  assert.equal((await post("/api/browser/v1/jobs/job_1/input", sealedBody(reply, "jobs.input", await issue(), inputPath, "ch-1|2"),
    {...AUTH, "X-DP-Nonce": identifier()})).status, 400);
  assert.equal(dp.state.answers.length, 0);
  const inputNonce = await issue();
  const own2 = identifier();
  const verdict = await post("/api/browser/v1/jobs/job_1/input", sealedBody(reply, "jobs.input", inputNonce, inputPath, "ch-1|1"),
    {...AUTH, "X-DP-Nonce": own2});
  assert.equal(verdict.status, 200);
  assert.equal(verify(verdict.body, "input-verdict", `${own2}.${inputNonce}`, inputPath), true);
  assert.equal(dp.state.answers.length, 1);
  ok("authenticated question (header nonce); sealed answer bound to its question; MAC'd verdict");
}

{
  // The in-place upgrade: a new epoch, nonces of the old one forgotten.
  const old = await issue();
  const {a, window, start} = await begin("/api/browser/v1/trust/start", "/api/browser/v1/trust/key", {}, AUTH);
  const wrong = await post("/api/browser/v1/trust/confirm", {mac: keyMacs({...a, secret: Buffer.alloc(32, 9)}, true)}, AUTH);
  assert.equal(wrong.body.status, "failed");
  const fresh = await begin("/api/browser/v1/trust/start", "/api/browser/v1/trust/key", {}, AUTH);
  const mac = keyMacs(fresh.a, true);
  assert.equal((await post("/api/browser/v1/trust/confirm", {mac}, AUTH)).body.status, "pending");
  dp.windowAnswer(fresh.window.ref, true);
  await wait(2050);
  const done = (await post("/api/browser/v1/trust/confirm", {mac}, AUTH)).body;
  assert.equal(done.status, "approved");
  assert.equal(verifyKeyMacs(fresh.a, done.mac, false), true);
  const root = trustRoot(fresh.a);
  assert.equal(done.complete, completionMac(root, fresh.start.transaction_id, ORIGIN, "tok-1", done.epoch, done.label, "upgrade"));
  assert.notEqual(done.epoch, trust.epoch);
  const before = trust;
  trust = {root, epoch: done.epoch, tokenId: "tok-1"};
  // A nonce issued under the old epoch does not open under the new one.
  assert.equal((await post("/api/browser/v1/jobs", sealedBody({idempotency_key: "k9", source: {kind: "magnet", magnet: "m"}},
    "jobs.submit", old, "POST /api/browser/v1/jobs"), {...AUTH, "X-DP-Nonce": identifier()})).status, 400);
  // Sealed under the old root at the new epoch: refused.
  const stale = await issue();
  const withOld = {sealed: {v: 1, epoch: trust.epoch, nonce: stale, ...seal(before.root, Buffer.from("{}"),
    sealAad("jobs.submit", ORIGIN, "tok-1", trust.epoch, stale, "POST /api/browser/v1/jobs", ""))}};
  assert.equal((await post("/api/browser/v1/jobs", withOld, {...AUTH, "X-DP-Nonce": identifier()})).status, 400);
  void a; void window; void start;
  ok("upgrade: a wrong MAC fails; the right one completes at a new epoch; the old epoch's nonce and root refused");
}

await dp.close();
console.log(`all ${checks} checks passed`);
