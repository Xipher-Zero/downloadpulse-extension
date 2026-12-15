// SPDX-License-Identifier: GPL-2.0-or-later
// The secured connection to DownloadPulse on this computer (AUDIT-1.0.16 AC-01, design S).
//
// Over the desktop application's Local Port the browser token travels as plain HTTP on loopback,
// where another program -- one holding the port, or relaying it -- can read it. So this extension
// and DownloadPulse also agree a TRUST KEY that never travels:
//
// * Enrollment is Matrix ``m.sas.v1`` key verification (decimal short authentication strings):
//   this extension starts, DownloadPulse commits to its key before it sees ours, both derive the
//   shared secret, and the person compares the same three numbers here and in DownloadPulse's own
//   window. Each side then proves the shared secret with a MAC over its own key. Every departure
//   from Matrix is a named domain-separation prefix (DownloadPulse GATE2-DESIGN.md §18.5).
// * Sealing: everything a submission, an intent or an answer to a sign-in carries travels as one
//   AES-256-GCM envelope, bound to the operation, route, connection, epoch and a single-use nonce
//   DownloadPulse issued.
// * DownloadPulse's answers about those operations carry a MAC under the trust key.
//
// WebCrypto only (X25519, HKDF-SHA-256, HMAC-SHA-256, AES-GCM); every key kept is
// non-extractable, in the extension origin's IndexedDB (secrets.ts). DownloadPulse's own side,
// with the same constants: backend/auth/browser_trust.py.

import {secretValue, setSecretValue} from "./secrets";

export const TRUST_VERSION = 1;
export const START_USER = "browser";
export const ACCEPT_USER = "downloadpulse";
const SAS_PREFIX = "DOWNLOADPULSE_BROWSER_SAS";
const MAC_PREFIX = "DOWNLOADPULSE_BROWSER_MAC";
const ROOT_PREFIX = "DOWNLOADPULSE_BROWSER_TRUST_ROOT|";
const SUBKEY_PREFIX = "DOWNLOADPULSE_BROWSER/1|";
const IDENTIFIER = /^[A-Za-z0-9_-]{22}$/;
const KEY = /^[A-Za-z0-9+/]{43}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const subtle = (): SubtleCrypto => globalThis.crypto.subtle;

export class TrustError extends Error {}

// ── encodings ──────────────────────────────────────────────────────────────

/** Unpadded standard base64 (Matrix's encoding). */
export function b64(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = "";
  for (const byte of array) text += String.fromCharCode(byte);
  return btoa(text).replace(/=+$/, "");
}

export function unb64(text: unknown, length?: number): Uint8Array {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]*$/.test(text) || text.length % 4 === 1) throw new TrustError("encoding");
  const raw = atob(text + "=".repeat((4 - (text.length % 4)) % 4));
  const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
  if (length !== undefined && bytes.length !== length) throw new TrustError("length");
  return bytes;
}

/** Unambiguous framing: each item as its 4-byte big-endian length and its bytes. */
export function canon(...items: (string | Uint8Array)[]): Uint8Array {
  const parts = items.map((item) => (typeof item === "string" ? encoder.encode(item) : item));
  const out = new Uint8Array(parts.reduce((total, part) => total + 4 + part.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const part of parts) {
    view.setUint32(at, part.length);
    out.set(part, at + 4);
    at += 4 + part.length;
  }
  return out;
}

/** Matrix canonical JSON for the ASCII-only start content: keys sorted, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 128 random bits, base64url: 22 characters (device and transaction IDs, nonces). */
export function identifier(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * The one origin every sealed and authenticated message names: ``http://127.0.0.1:<port>``,
 * however the connection's address is spelled (``localhost`` too) -- DownloadPulse names the same
 * (browser_routes.trust_origin).
 */
export function trustOrigin(origin: string): string {
  const url = new URL(origin);
  return `http://127.0.0.1:${url.port || "80"}`;
}

// ── HKDF / HMAC / AES-GCM ─────────────────────────────────────────────────

async function hkdfBase(material: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", material as BufferSource, "HKDF", false, ["deriveBits", "deriveKey"]);
}

function hkdfParams(info: string, salt?: Uint8Array): HkdfParams {
  return {name: "HKDF", hash: "SHA-256", salt: (salt ?? new Uint8Array(0)) as BufferSource, info: encoder.encode(info)};
}

async function bits(base: CryptoKey, info: string, length: number, salt?: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().deriveBits(hkdfParams(info, salt), base, length * 8));
}

async function hmacKey(base: CryptoKey, info: string): Promise<CryptoKey> {
  return subtle().deriveKey(hkdfParams(info), base, {name: "HMAC", hash: "SHA-256", length: 256}, false, ["sign", "verify"]);
}

async function aesKey(base: CryptoKey, info: string, salt?: Uint8Array): Promise<CryptoKey> {
  return subtle().deriveKey(hkdfParams(info, salt), base, {name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
}

async function sign(key: CryptoKey, message: Uint8Array): Promise<string> {
  return b64(await subtle().sign("HMAC", key, message as BufferSource));
}

/** Equal strings, compared in time independent of where they differ. */
function same(a: unknown, b: string): boolean {
  if (typeof a !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ── enrollment: Matrix m.sas.v1, this extension the start sender ─────────

export interface StartContent {
  v: number; method: string; key_agreement_protocols: string[]; hashes: string[];
  message_authentication_codes: string[]; short_authentication_string: string[];
  transaction_id: string; from_device: string;
}

export function startContent(transaction: string, device: string): StartContent {
  return {v: TRUST_VERSION, method: "m.sas.v1", key_agreement_protocols: ["curve25519-hkdf-sha256"],
    hashes: ["sha256"], message_authentication_codes: ["hkdf-hmac-sha256.v2"],
    short_authentication_string: ["decimal"], transaction_id: transaction, from_device: device};
}

export async function commitment(acceptKey: string, content: StartContent): Promise<string> {
  return b64(await subtle().digest("SHA-256", encoder.encode(acceptKey + canonicalJson(content))));
}

export async function newKeyPair(): Promise<{privateKey: CryptoKey; publicKey: string}> {
  const pair = await subtle().generateKey({name: "X25519"}, false, ["deriveBits"]) as CryptoKeyPair;
  return {privateKey: pair.privateKey, publicKey: b64(await subtle().exportKey("raw", pair.publicKey))};
}

/** One side's view of a completed key agreement: the secret as a non-extractable HKDF key. */
export interface Agreement {
  secret: CryptoKey;
  startDevice: string; startKey: string; acceptDevice: string; acceptKey: string; transaction: string;
}

/** X25519 with DownloadPulse's key; an all-zero shared secret (a low-order key) is refused. */
export async function agree(privateKey: CryptoKey, ownKey: string, peerKey: unknown, ownDevice: string,
                            peerDevice: string, transaction: string): Promise<Agreement> {
  if (typeof peerKey !== "string" || !KEY.test(peerKey) || !IDENTIFIER.test(peerDevice)) throw new TrustError("key");
  const peer = await subtle().importKey("raw", unb64(peerKey, 32) as BufferSource, {name: "X25519"}, true, []);
  let shared: Uint8Array;
  try {
    shared = new Uint8Array(await subtle().deriveBits({name: "X25519", public: peer} as EcdhKeyDeriveParams, privateKey, 256));
  } catch {
    throw new TrustError("key");
  }
  if (shared.every((byte) => byte === 0)) throw new TrustError("key");
  const secret = await hkdfBase(shared);
  shared.fill(0);
  return {secret, startDevice: ownDevice, startKey: ownKey, acceptDevice: peerDevice, acceptKey: peerKey, transaction};
}

/** The three numbers both sides show (Matrix decimal SAS, under DownloadPulse's prefix). */
export async function sasNumbers(a: Agreement): Promise<[number, number, number]> {
  const info = [SAS_PREFIX, START_USER, a.startDevice, a.startKey, ACCEPT_USER, a.acceptDevice, a.acceptKey,
    a.transaction].join("|");
  const b = await bits(a.secret, info, 6);
  return [((b[0]! << 5) | (b[1]! >> 3)) + 1000,
    (((b[1]! & 0x7) << 10) | (b[2]! << 2) | (b[3]! >> 6)) + 1000,
    (((b[3]! & 0x3f) << 7) | (b[4]! >> 1)) + 1000];
}

async function mac(a: Agreement, owner: [string, string, string, string], keyId: string, message: string): Promise<string> {
  const info = MAC_PREFIX + owner.join("") + a.transaction + keyId;
  return sign(await hmacKey(a.secret, info), encoder.encode(message));
}

export interface KeyMacs { mac: Record<string, string>; keys: string }

/** The MAC one side sends: over its own key (``x25519:<device>``) and over the key-ID list. */
export async function keyMacs(a: Agreement, start: boolean): Promise<KeyMacs> {
  const owner: [string, string, string, string] = start
    ? [START_USER, a.startDevice, ACCEPT_USER, a.acceptDevice] : [ACCEPT_USER, a.acceptDevice, START_USER, a.startDevice];
  const keyId = `x25519:${owner[1]}`;
  return {mac: {[keyId]: await mac(a, owner, keyId, start ? a.startKey : a.acceptKey)},
    keys: await mac(a, owner, "KEY_IDS", keyId)};
}

export async function verifyKeyMacs(a: Agreement, received: unknown, start: boolean): Promise<boolean> {
  const item = received as {mac?: unknown; keys?: unknown} | null;
  if (!item || typeof item !== "object" || !item.mac || typeof item.mac !== "object") return false;
  const expected = await keyMacs(a, start);
  const got = item.mac as Record<string, unknown>;
  if (Object.keys(got).length !== Object.keys(expected.mac).length) return false;
  return Object.entries(expected.mac).every(([id, value]) => same(got[id], value)) && same(item.keys, expected.keys);
}

/** DownloadPulse's addition: the connection's trust key, from the secret and the whole transcript. */
export async function trustRoot(a: Agreement): Promise<CryptoKey> {
  const info = ROOT_PREFIX + [a.startDevice, a.startKey, a.acceptDevice, a.acceptKey, a.transaction].join("|");
  const root = await bits(a.secret, info, 32);
  const key = await hkdfBase(root);
  root.fill(0);
  return key;
}

/** The new connection's token, opened from its release (one use of a one-use key). */
export async function openReleasedToken(root: CryptoKey, transaction: string, origin: string, tokenId: string,
                                        epoch: string, released: unknown): Promise<string> {
  const item = released as {iv?: unknown; ct?: unknown} | null;
  const key = await aesKey(root, SUBKEY_PREFIX + `token-release|${transaction}`);
  try {
    const plain = await subtle().decrypt({name: "AES-GCM", iv: unb64(item?.iv, 12) as BufferSource,
      additionalData: canon("dp-token-release-1", transaction, origin, tokenId, epoch) as BufferSource},
    key, unb64(item?.ct) as BufferSource);
    return decoder.decode(plain);
  } catch {
    throw new TrustError("release");
  }
}

/** Whether DownloadPulse's statement of what the enrollment established is authentic. */
export async function verifyCompletion(root: CryptoKey, transaction: string, origin: string, tokenId: string,
                                       epoch: string, label: string, kind: "pairing" | "upgrade",
                                       received: unknown): Promise<boolean> {
  const key = await hmacKey(root, SUBKEY_PREFIX + `enroll-complete|${transaction}`);
  return same(received, await sign(key, canon("dp-enroll-complete-1", transaction, origin, tokenId, epoch, label, kind)));
}

// ── the enrolled connection ───────────────────────────────────────────────

export interface Trust { tokenDigest: string; tokenId: string; epoch: string; root: CryptoKey }

export async function identityProof(trust: Trust, origin: string, nonce: string): Promise<string> {
  return sign(await hmacKey(trust.root, `${SUBKEY_PREFIX}identity`),
    canon("dp-identity-2", origin, trust.tokenId, trust.epoch, nonce));
}

export async function answerMac(trust: Trust, kind: string, origin: string, requestNonce: string, methodPath: string,
                                payload: string): Promise<string> {
  return sign(await hmacKey(trust.root, `${SUBKEY_PREFIX}d2e`),
    canon("dp-d2e-1", kind, origin, trust.tokenId, trust.epoch, requestNonce, methodPath, payload));
}

/** One answer from DownloadPulse to a secured connection, verified; its content, or a TrustError. */
export async function verifiedAnswer(trust: Trust, kind: string, origin: string, requestNonce: string,
                                     methodPath: string, body: unknown): Promise<unknown> {
  const item = body as {payload?: unknown; auth?: {v?: unknown; epoch?: unknown; mac?: unknown}} | null;
  if (!item || typeof item.payload !== "string" || item.auth?.v !== 1 || item.auth.epoch !== trust.epoch
      || !same(item.auth.mac, await answerMac(trust, kind, origin, requestNonce, methodPath, item.payload))) {
    throw new TrustError("answer");
  }
  return JSON.parse(item.payload) as unknown;
}

export interface Sealed { v: 1; epoch: string; nonce: string; salt: string; iv: string; ct: string }

/** ``body`` sealed to this connection, for one operation on one route, under one issued nonce. */
export async function seal(trust: Trust, body: unknown, op: string, origin: string, nonce: string, methodPath: string,
                           resource = ""): Promise<Sealed> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(trust.root, `${SUBKEY_PREFIX}seal`, salt);
  const aad = canon("dp-seal-1", op, origin, trust.tokenId, trust.epoch, nonce, methodPath, resource);
  const ct = await subtle().encrypt({name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource}, key,
    encoder.encode(JSON.stringify(body)) as BufferSource);
  return {v: 1, epoch: trust.epoch, nonce, salt: b64(salt), iv: b64(iv), ct: b64(ct)};
}

// ── kept trust (IndexedDB, non-extractable) ───────────────────────────────

const storage = (): boolean => typeof indexedDB !== "undefined";

export async function tokenDigest(browserToken: string): Promise<string> {
  return b64(await subtle().digest("SHA-256", encoder.encode(browserToken)));
}

/** ``server``'s secured connection for ``browserToken``; null: an unsecured one. */
export async function keptTrust(server: string, browserToken: string): Promise<Trust | null> {
  if (!storage()) return null;
  const kept = await secretValue<Trust>(`trust@${server}`);
  return kept && kept.tokenDigest === (await tokenDigest(browserToken)) ? kept : null;
}

/** Whether ``server`` was ever secured for ``browserToken`` -- then nothing sensitive goes unsealed, ever. */
export async function everSecured(server: string, browserToken: string): Promise<boolean> {
  return (await keptTrust(server, browserToken)) !== null;
}

export async function keepTrust(server: string, trust: Trust | null): Promise<void> {
  if (storage()) await setSecretValue(`trust@${server}`, trust);
}
