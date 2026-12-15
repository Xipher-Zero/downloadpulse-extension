// SPDX-License-Identifier: GPL-2.0-or-later
// The fake DownloadPulse's half of the secured connection (AUDIT-1.0.16 AC-01, design S), in
// node:crypto: a line-for-line port of DownloadPulse's backend/auth/browser_trust.py (the accept
// sender of Matrix m.sas.v1, the trust root, the token release, identity v2, sealing and the MAC'd
// answers). Checked against test/unit/trust-vectors.json by fake-trust-check.mjs before any browser
// test uses it. Nothing here is the extension's code: the extension's half is src/shared/trust.ts,
// exercised unchanged through the built extension.
//
// Also the test-side half of a person's comparison (``compareAndApprove``): the extension shows
// its numbers in its popup, the person compares them with DownloadPulse's window (here the fake's
// ``windowPending``), chooses Codes match in the popup and approves in DownloadPulse's window
// (``windowAnswer``).
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual,
} from "node:crypto";

export const TRUST_VERSION = 1;
export const START_USER = "browser";
export const ACCEPT_USER = "downloadpulse";
const SAS_PREFIX = "DOWNLOADPULSE_BROWSER_SAS";
const MAC_PREFIX = "DOWNLOADPULSE_BROWSER_MAC";
const ROOT_PREFIX = "DOWNLOADPULSE_BROWSER_TRUST_ROOT|";
const SUBKEY_PREFIX = "DOWNLOADPULSE_BROWSER/1|";
export const IDENTIFIER = /^[A-Za-z0-9_-]{22}$/;
const MAC = /^[A-Za-z0-9+/]{43}$/;
export const NONCE_SECONDS = 120;
export const NONCES_PER_TOKEN = 32;

/** One refusal for every malformed, unauthenticated or stale envelope (browser_trust.TrustRefused). */
export class TrustRefused extends Error {
  constructor(message = "This request could not be verified.", code = "browser.trust.refused") {
    super(message);
    this.code = code;
  }
}

// ── encodings ────────────────────────────────────────────────────────────────

export const b64 = (bytes) => Buffer.from(bytes).toString("base64").replace(/=+$/, "");

export function unb64(text, length) {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]*$/.test(text) || text.length % 4 === 1) throw new TrustRefused();
  const bytes = Buffer.from(text + "=".repeat((4 - (text.length % 4)) % 4), "base64");
  if (length !== undefined && bytes.length !== length) throw new TrustRefused();
  return bytes;
}

export function canon(...items) {
  return Buffer.concat(items.map((item) => {
    const raw = typeof item === "string" ? Buffer.from(item, "utf8") : Buffer.from(item);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(raw.length);
    return Buffer.concat([length, raw]);
  }));
}

/** Python's json.dumps(value, sort_keys=True, separators=(",", ":")) -- ``ascii``: its default ensure_ascii. */
export function canonicalJson(value, ascii = false) {
  let text;
  if (Array.isArray(value)) text = `[${value.map((item) => canonicalJson(item, ascii)).join(",")}]`;
  else if (value && typeof value === "object") {
    // A key whose value is undefined is absent, as in JSON.stringify (no such value in Python).
    text = `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${canonicalJson(key, ascii)}:${canonicalJson(value[key], ascii)}`).join(",")}}`;
  } else text = JSON.stringify(value);
  return ascii ? text.replace(/[\u007f-￿]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`) : text;
}

export const hkdf = (ikm, info, length = 32, salt = Buffer.alloc(0)) =>
  Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(info, "utf8"), length));
const hmac = (key, message) => createHmac("sha256", key).update(message).digest();
export const identifier = () => randomBytes(16).toString("base64url");

/** Equal strings, compared in constant time (Python's hmac.compare_digest). */
function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// ── enrollment: Matrix m.sas.v1, DownloadPulse the accept sender ────────────

const START_KEYS = ["from_device", "hashes", "key_agreement_protocols", "message_authentication_codes", "method",
  "short_authentication_string", "transaction_id", "v"];

function strings(value) {
  if (!Array.isArray(value) || value.length > 8 || !value.every((item) => typeof item === "string" && item.length <= 64)) {
    throw new TrustRefused("This browser's secure connection request is not supported.", "browser.trust.unsupported");
  }
  return value;
}

/** The extension's start content, checked exactly as browser_trust.start_content checks it. */
export function startContent(body) {
  const unsupported = () => new TrustRefused("This browser's secure connection request is not supported.",
    "browser.trust.unsupported");
  if (!body || typeof body !== "object" || Array.isArray(body)
      || JSON.stringify(Object.keys(body).sort()) !== JSON.stringify(START_KEYS)) throw unsupported();
  if (body.v !== TRUST_VERSION || body.method !== "m.sas.v1"
      || !strings(body.key_agreement_protocols).includes("curve25519-hkdf-sha256")
      || !strings(body.hashes).includes("sha256")
      || !strings(body.message_authentication_codes).includes("hkdf-hmac-sha256.v2")
      || !strings(body.short_authentication_string).includes("decimal")
      || typeof body.transaction_id !== "string" || !IDENTIFIER.test(body.transaction_id)
      || typeof body.from_device !== "string" || !IDENTIFIER.test(body.from_device)) throw unsupported();
  return {...body};
}

export const commitment = (acceptKey, content) =>
  b64(createHash("sha256").update(acceptKey + canonicalJson(content), "utf8").digest());

/** An X25519 key pair: the private KeyObject and the public key, unpadded base64. */
export function newKeyPair() {
  const {privateKey, publicKey} = generateKeyPairSync("x25519");
  return {privateKey, publicKey: b64(Buffer.from(publicKey.export({format: "jwk"}).x, "base64url"))};
}

/** An X25519 private key from its 32 raw bytes (RFC 8410 PKCS#8), for the vectors. */
export const privateKeyFromHex = (hex) =>
  createPrivateKey({key: Buffer.from(`302e020100300506032b656e04220420${hex}`, "hex"), format: "der", type: "pkcs8"});

/** X25519 with the peer's key; an all-zero shared secret, or a key not 32 bytes, refused. */
export function agree(privateKey, ownKey, peerKey, {start, ownDevice, peerDevice, transaction}) {
  const peer = unb64(peerKey, 32);
  let secret;
  try {
    secret = diffieHellman({privateKey, publicKey: createPublicKey({key: {kty: "OKP", crv: "X25519",
      x: peer.toString("base64url")}, format: "jwk"})});
  } catch {
    throw new TrustRefused();
  }
  if (secret.every((byte) => byte === 0)) throw new TrustRefused();
  const peerB64 = b64(peer);
  return start
    ? {secret, startDevice: ownDevice, startKey: ownKey, acceptDevice: peerDevice, acceptKey: peerB64, transaction}
    : {secret, startDevice: peerDevice, startKey: peerB64, acceptDevice: ownDevice, acceptKey: ownKey, transaction};
}

export function sasNumbers(a) {
  const info = [SAS_PREFIX, START_USER, a.startDevice, a.startKey, ACCEPT_USER, a.acceptDevice, a.acceptKey,
    a.transaction].join("|");
  const b = hkdf(a.secret, info, 6);
  return [((b[0] << 5) | (b[1] >> 3)) + 1000,
    (((b[1] & 0x7) << 10) | (b[2] << 2) | (b[3] >> 6)) + 1000,
    (((b[3] & 0x3f) << 7) | (b[4] >> 1)) + 1000];
}

function mac(a, owner, keyId, message) {
  const info = MAC_PREFIX + owner.join("") + a.transaction + keyId;
  return b64(hmac(hkdf(a.secret, info, 32), Buffer.from(message, "utf8")));
}

export function keyMacs(a, start) {
  const owner = start ? [START_USER, a.startDevice, ACCEPT_USER, a.acceptDevice]
    : [ACCEPT_USER, a.acceptDevice, START_USER, a.startDevice];
  const keyId = `x25519:${owner[1]}`;
  return {mac: {[keyId]: mac(a, owner, keyId, start ? a.startKey : a.acceptKey)}, keys: mac(a, owner, "KEY_IDS", keyId)};
}

/** Whether ``received`` is exactly the MAC the start (or accept) side must send (browser_trust.verify_key_macs). */
export function verifyKeyMacs(a, received, start) {
  if (!received || typeof received !== "object" || JSON.stringify(Object.keys(received).sort()) !== '["keys","mac"]'
      || !received.mac || typeof received.mac !== "object") return false;
  const expected = keyMacs(a, start);
  if (JSON.stringify(Object.keys(received.mac).sort()) !== JSON.stringify(Object.keys(expected.mac).sort())) return false;
  return Object.entries(expected.mac).every(([id, value]) => typeof received.mac[id] === "string" && MAC.test(received.mac[id])
    && same(received.mac[id], value)) && typeof received.keys === "string" && MAC.test(received.keys)
    && same(received.keys, expected.keys);
}

export const trustRoot = (a) =>
  hkdf(a.secret, ROOT_PREFIX + [a.startDevice, a.startKey, a.acceptDevice, a.acceptKey, a.transaction].join("|"), 32);

export const subkey = (root, purpose) => hkdf(root, SUBKEY_PREFIX + purpose, 32);

/** The new connection's token, encrypted to the extension that took part in the exchange. */
export function releaseToken(root, transaction, origin, tokenId, epoch, raw, iv = randomBytes(12)) {
  const cipher = createCipheriv("aes-256-gcm", subkey(root, `token-release|${transaction}`), iv);
  cipher.setAAD(canon("dp-token-release-1", transaction, origin, tokenId, epoch));
  const ct = Buffer.concat([cipher.update(raw, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return {iv: b64(iv), ct: b64(ct)};
}

export const completionMac = (root, transaction, origin, tokenId, epoch, label, kind) =>
  b64(hmac(subkey(root, `enroll-complete|${transaction}`),
    canon("dp-enroll-complete-1", transaction, origin, tokenId, epoch, label, kind)));

// ── the enrolled connection ──────────────────────────────────────────────────

export const identityProof = (root, origin, tokenId, epoch, nonce) =>
  b64(hmac(subkey(root, "identity"), canon("dp-identity-2", origin, tokenId, epoch, nonce)));

export const answerMac = (root, kind, origin, tokenId, epoch, requestNonce, methodPath, payload) =>
  b64(hmac(subkey(root, "d2e"), canon("dp-d2e-1", kind, origin, tokenId, epoch, requestNonce, methodPath, payload)));

export const sealAad = (op, origin, tokenId, epoch, nonce, methodPath, resource) =>
  canon("dp-seal-1", op, origin, tokenId, epoch, nonce, methodPath, resource);

/** The extension's sealing, for the self-check's own client (the extension itself seals in trust.ts). */
export function seal(root, plaintext, aad) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", hkdf(root, `${SUBKEY_PREFIX}seal`, 32, salt), iv);
  cipher.setAAD(aad);
  return {salt: b64(salt), iv: b64(iv), ct: b64(Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]))};
}

export function openSealed(root, envelope, aad) {
  if (!envelope || typeof envelope !== "object") throw new TrustRefused();
  const salt = unb64(envelope.salt, 16), iv = unb64(envelope.iv, 12), ct = unb64(envelope.ct);
  if (ct.length < 16) throw new TrustRefused();
  try {
    const decipher = createDecipheriv("aes-256-gcm", hkdf(root, `${SUBKEY_PREFIX}seal`, 32, salt), iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    return Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
  } catch {
    throw new TrustRefused();
  }
}

/** Single-use nonces for sealed requests, in memory (browser_trust.NonceStore). */
export class NonceStore {
  constructor(clock = () => performance.now() / 1000) {
    this.issued = new Map();
    this.clock = clock;
  }

  purge(now) {
    for (const [nonce, entry] of this.issued) if (entry.expires <= now) this.issued.delete(nonce);
  }

  issue(tokenId, epoch) {
    const now = this.clock();
    this.purge(now);
    const mine = [...this.issued].filter(([, entry]) => entry.tokenId === tokenId).map(([nonce]) => nonce);
    for (const nonce of mine.slice(0, Math.max(0, mine.length - NONCES_PER_TOKEN + 1))) this.issued.delete(nonce);
    const nonce = identifier();
    this.issued.set(nonce, {tokenId, epoch, expires: now + NONCE_SECONDS});
    return nonce;
  }

  /** Popped whatever the outcome, so it is never tried twice. */
  consume(nonce, tokenId, epoch) {
    if (typeof nonce !== "string") return false;
    const entry = this.issued.get(nonce);
    this.issued.delete(nonce);
    return entry !== undefined && entry.tokenId === tokenId && entry.epoch === epoch && entry.expires > this.clock();
  }

  forget(tokenId) {
    for (const [nonce, entry] of this.issued) if (entry.tokenId === tokenId) this.issued.delete(nonce);
  }
}

// ── the person's comparison (test side) ──────────────────────────────────────

/**
 * What a person does during a secure connection to DownloadPulse on this computer: reads the three
 * numbers the extension's popup shows, compares them with the ones DownloadPulse's window shows
 * (the fake's ``windowPending``), chooses Codes match in the popup and approves in DownloadPulse's
 * window. ``expect`` is the spec's own (@playwright/test).
 */
export async function compareAndApprove(popup, dp, expect) {
  const match = popup.getByRole("button", {name: "Codes match", exact: true});
  await expect(match).toBeVisible({timeout: 15_000});
  const shown = (await popup.getByTestId("code").textContent()).trim().split(/\s+/).map(Number);
  expect(shown).toHaveLength(3);
  await expect.poll(() => dp.windowPending().length, {timeout: 15_000}).toBe(1);
  const [asked] = dp.windowPending();
  // The same three numbers on both sides: nothing in between.
  expect(asked.numbers).toEqual(shown);
  await match.click();
  dp.windowAnswer(asked.ref, true);
}

/**
 * The person's part of connecting to this fake once Connect was chosen: for one that secures its
 * connections (``secure``), the comparison above; for one that cannot, its pairing code shown and
 * approved on its page, as before AC-01.
 */
export async function approveConnection(popup, dp, expect) {
  if (dp.state.secure) return compareAndApprove(popup, dp, expect);
  await expect(popup.getByTestId("code")).toBeVisible();
  dp.answer("approved");
}
