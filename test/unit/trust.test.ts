// SPDX-License-Identifier: GPL-2.0-or-later
// AUDIT-1.0.16 AC-01: this extension's half of the secure connection, against the shared vectors
// (trust-vectors.json, a byte-identical copy of DownloadPulse's backend/tests/fixtures/trust-vectors.json,
// generated from the specification by trust_vectors_generate.py -- not by either implementation).
import {test} from "node:test";
import assert from "node:assert/strict";
import {createDecipheriv, hkdfSync} from "node:crypto";
import {
  agree, commitment, keyMacs, openReleasedToken, sasNumbers, seal, startContent, trustRoot, verifiedAnswer,
  verifyCompletion, verifyKeyMacs, identityProof, TrustError, type Agreement, type Trust,
} from "../../src/shared/trust";
import vectors from "./trust-vectors.json";

const V = vectors;
const subtle = globalThis.crypto.subtle;
const hex = (text: string): Uint8Array => Uint8Array.from(text.match(/../g)!.map((pair) => parseInt(pair, 16)));
const fromB64 = (text: string): Buffer => Buffer.from(text, "base64");

async function privateKey(rawHex: string): Promise<CryptoKey> {
  // PKCS#8 for X25519 (RFC 8410): the fixed prefix, then the 32-byte private key.
  const pkcs8 = new Uint8Array([...hex("302e020100300506032b656e04220420"), ...hex(rawHex)]);
  return subtle.importKey("pkcs8", pkcs8, {name: "X25519"}, false, ["deriveBits"]);
}

async function agreement(): Promise<Agreement> {
  return agree(await privateKey(V.extension_private_hex), V.extension_key, V.downloadpulse_key, V.extension_device,
    V.downloadpulse_device, V.transaction);
}

async function trust(): Promise<Trust> {
  return {tokenDigest: "", tokenId: V.token_id, epoch: V.epoch,
    root: await subtle.importKey("raw", hex(V.root_hex), "HKDF", false, ["deriveBits", "deriveKey"])};
}

test("the start content, its commitment and the three numbers are Matrix m.sas.v1's", async () => {
  assert.deepEqual(startContent(V.transaction, V.extension_device), V.start_content);
  assert.equal(await commitment(V.downloadpulse_key, V.start_content), V.commitment);
  assert.deepEqual(await sasNumbers(await agreement()), V.sas);
});

test("key MACs: ours as the vectors say; DownloadPulse's verified, and only DownloadPulse's", async () => {
  const a = await agreement();
  assert.deepEqual(await keyMacs(a, true), V.extension_mac);
  assert.equal(await verifyKeyMacs(a, V.downloadpulse_mac, false), true);
  assert.equal(await verifyKeyMacs(a, V.extension_mac, false), false);   // our own MAC reflected back
  const altered = {...V.downloadpulse_mac, keys: V.extension_mac.keys};
  assert.equal(await verifyKeyMacs(a, altered, false), false);
});

test("the trust root, the released token and the completion MAC", async () => {
  const root = await trustRoot(await agreement());
  assert.equal(await openReleasedToken(root, V.transaction, V.origin, V.token_id, V.epoch, V.token_release), V.raw_token);
  // Bound to the token ID and the epoch: either changed, it does not open.
  await assert.rejects(openReleasedToken(root, V.transaction, V.origin, V.token_id.replace("1", "2"), V.epoch, V.token_release), TrustError);
  await assert.rejects(openReleasedToken(root, V.transaction, V.origin, V.token_id, V.nonce, V.token_release), TrustError);
  assert.equal(await verifyCompletion(root, V.transaction, V.origin, V.token_id, V.epoch, V.label, "pairing", V.complete_pairing), true);
  assert.equal(await verifyCompletion(root, V.transaction, V.origin, V.token_id, V.epoch, V.label, "upgrade", V.complete_upgrade), true);
  // Review S2: a completion naming another connection's token, or the other kind, is not believed.
  assert.equal(await verifyCompletion(root, V.transaction, V.origin, "00000000-0000-4000-8000-000000000002", V.epoch, V.label,
    "upgrade", V.complete_upgrade), false);
  assert.equal(await verifyCompletion(root, V.transaction, V.origin, V.token_id, V.epoch, V.label, "upgrade", V.complete_pairing), false);
});

test("an all-zero shared secret (a low-order key) is refused", async () => {
  const zero = Buffer.alloc(32).toString("base64").replace(/=+$/, "");
  await assert.rejects(agree(await privateKey(V.extension_private_hex), V.extension_key, zero, V.extension_device,
    V.downloadpulse_device, V.transaction), TrustError);
});

test("identity proof v2 and DownloadPulse's MAC'd answers", async () => {
  const t = await trust();
  assert.equal(await identityProof(t, V.origin, V.nonce), V.identity_proof);
  const body = {payload: V.answer.payload, auth: {v: 1, epoch: V.epoch, mac: V.answer.mac}};
  assert.deepEqual(await verifiedAnswer(t, V.answer.kind, V.origin, V.nonce, V.answer.method_path, body), {accepted: true});
  // Another kind, another request's nonce, another route, an altered payload or epoch: refused.
  for (const [kind, nonce, path, item] of [
    ["input-challenge", V.nonce, V.answer.method_path, body],
    [V.answer.kind, "A".repeat(22), V.answer.method_path, body],
    [V.answer.kind, V.nonce, "POST /api/browser/v1/jobs/job_2/input", body],
    [V.answer.kind, V.nonce, V.answer.method_path, {...body, payload: '{"accepted":false}'}],
    [V.answer.kind, V.nonce, V.answer.method_path, {...body, auth: {...body.auth, epoch: V.nonce}}],
  ] as const) {
    await assert.rejects(verifiedAnswer(t, kind, V.origin, nonce, path, item), TrustError);
  }
});

test("sealing: what this extension seals opens with the specification's key and AAD, and nothing else", async () => {
  const t = await trust();
  const [, op, origin, , , nonce, methodPath, resource] = V.seal.aad;
  const body = JSON.parse(V.seal.plaintext) as unknown;
  const sealed = await seal(t, body, op!, origin!, nonce!, methodPath!, resource!);
  assert.equal(sealed.epoch, V.epoch);
  // Opened independently (node:crypto, from the root bytes): HKDF(root, salt, "DOWNLOADPULSE_BROWSER/1|seal").
  const key = Buffer.from(hkdfSync("sha256", hex(V.root_hex), fromB64(sealed.salt), "DOWNLOADPULSE_BROWSER/1|seal", 32));
  const open = (aadItems: string[]): string => {
    const raw = fromB64(sealed.ct);
    const decipher = createDecipheriv("aes-256-gcm", key, fromB64(sealed.iv));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const framed = Buffer.concat(aadItems.map((item) => {
      const bytes = Buffer.from(item, "utf8");
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      return Buffer.concat([length, bytes]);
    }));
    decipher.setAAD(framed);
    return Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString("utf8");
  };
  assert.equal(open(V.seal.aad), V.seal.plaintext);
  for (let index = 1; index < V.seal.aad.length; index++) {
    const altered = [...V.seal.aad];
    altered[index] = `${altered[index]}x`;
    assert.throws(() => open(altered), undefined, `AAD item ${index}`);
  }
  // Two seals of the same body never share a salt or an IV.
  const again = await seal(t, body, op!, origin!, nonce!, methodPath!, resource!);
  assert.notEqual(again.salt, sealed.salt);
  assert.notEqual(again.iv, sealed.iv);
});
