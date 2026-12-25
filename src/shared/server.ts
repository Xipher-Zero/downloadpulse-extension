// SPDX-License-Identifier: GPL-2.0-or-later
// The one DownloadPulse HTTP client (WS-E1 B8): every request omits
// credentials (a session cookie must never ride along with the browser
// token; DebridPulse BROWSER_CLIENT.md §4), has a timeout, and fails typed.

import {freshNonce, identityProof, knownIdentity, rememberIdentity} from "./identity";
import {
  everSecured, identifier, identityProof as trustProof, keptTrust, seal, trustOrigin, verifiedAnswer, type Trust,
} from "./trust";

// The pairing protocol, by the name the server gives it: DownloadPulse 1.0.0
// names it downloadpulse.browser/1; the same protocol was debridpulse.browser/1
// before the rename (1.0.14). Either is this extension's protocol.
export const PROTOCOLS: readonly string[] = ["downloadpulse.browser/1", "debridpulse.browser/1"];
const speaks = (protocol: unknown): boolean => typeof protocol === "string" && PROTOCOLS.includes(protocol);
export const LOCAL_ORIGINS = ["http://127.0.0.1:8095", "http://localhost:8095"] as const;

/**
 * Where the extension reaches ``origin``: a connection saved as ``localhost`` is reached at
 * ``127.0.0.1``, never by that name (1.0.9, AUDIT-1.0.9 R1-1). Chromium tries ``localhost`` at
 * ``[::1]`` first, where the desktop application doesn't listen, so another program listening
 * there could pass what it was sent on to the real DownloadPulse -- and its identity proof with
 * it -- while it reads everything in between. The saved origin itself is unchanged: it stays the
 * connection's name, its proofs' origin and its key.
 */
export function reachedAt(origin: string): string {
  try {
    const url = new URL(origin);
    if (url.hostname !== "localhost") return origin;
    url.hostname = "127.0.0.1";
    return url.origin;
  } catch {
    return origin;
  }
}

/** DownloadPulse on this computer: a loopback origin (the desktop application, or a local install). */
export function isLocal(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    // All of 127.0.0.0/8 is this computer, not only 127.0.0.1 (review, 2026-11-19).
    return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch {
    return false;
  }
}

/**
 * Whether a video's sign-in (its site's cookies) may be sent to the DownloadPulse at ``origin``:
 * only over HTTPS or to this computer, never over plain HTTP -- not even to a server on the
 * person's network chosen on the plain-HTTP warning (review, 2026-11-19).
 */
export function signInMayTravel(origin: string): boolean {
  try {
    return new URL(origin).protocol === "https:" || isLocal(origin);
  } catch {
    return false;
  }
}
const TIMEOUT_MS = 8000;
/** A submission carrying a captured file (up to ~21 MB as base64) gets longer than a plain request. */
export const UPLOAD_TIMEOUT_MS = 120_000;

export type Failure =
  | "unreachable" | "certificate" | "not_downloadpulse" | "too_old" | "denied" | "expired"
  | "permission" | "unauthorized" | "failed" | "https_only" | "insecure_refused" | "blocked" | "setup_incomplete"
  // This browser is connected to as many servers as it may be (WS-X1).
  | "too_many"
  // AC-01: a secure pairing's verification failed (the numbers' exchange did not complete as it
  // must -- another program may be in between); and a secured connection that cannot prove itself now.
  | "trust_failed" | "not_secured";

export class ServerError extends Error {
  /** ``retryable``: DownloadPulse said to try again (a secured connection it could not check just then). */
  constructor(public readonly failure: Failure, message = failure, public readonly retryable = false) {
    super(message);
  }
}

/**
 * How a server is reached (store review, 2026-11-18): DownloadPulse on this
 * computer over plain HTTP; any other server over HTTPS; plain HTTP to another
 * server only as the person's deliberate choice, and only on a private network
 * (the connection key and downloads would cross it unencrypted); never plain
 * HTTP across the internet. Nothing falls back from HTTPS to HTTP silently.
 */
export type Transport = "local" | "https" | "lan-http" | "public-http";

export interface ServerAddress { origin: string; transport: Transport; schemeGiven: boolean; privateHost: boolean }

/** A host on a private network: RFC 1918 and link-local addresses, IPv6 unique-local and link-local, local names. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    // 100.64.0.0/10: Tailscale's addresses, counted as the person's network (operator, 2026-11-19).
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127);
  }
  if (host.includes(":")) return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
  return !host.includes(".") || /\.(local|lan|home\.arpa|internal|localdomain|ts\.net)$/.test(host);
}

/**
 * 100.64.0.0/10: Tailscale's addresses, which count as the person's network (isPrivateHost) -- but
 * carrier-grade NAT uses the same range for networks an internet provider shares among its
 * customers, so plain HTTP there is warned about separately (1.0.3, review 2026-11-22).
 */
export function isSharedAddressRange(hostname: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(hostname.replace(/^\[|\]$/g, ""));
  return Boolean(v4 && Number(v4[1]) === 100 && Number(v4[2]) >= 64 && Number(v4[2]) <= 127);
}

/** An address (as DNS answers it) on this computer or the private network. */
function privateAddress(address: string): boolean {
  const host = address.toLowerCase();
  if (host === "::1" || /^127\./.test(host)) return true;
  return (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) && isPrivateHost(host);
}

/**
 * Split DNS (operator, 2026-11-19): a name that looks like an internet name but
 * resolves only to private addresses (``nas.home.example.com``) counts as the
 * private network. Firefox only: Chromium gives an extension no DNS lookup, so
 * there such a name stays HTTPS-only. Every address must be private.
 */
export async function resolvesPrivate(hostname: string): Promise<boolean> {
  const dns = (globalThis as unknown as {browser?: {dns?: {resolve(host: string): Promise<{addresses: string[]}>}}}).browser?.dns;
  if (!dns) return false;
  try {
    const {addresses} = await dns.resolve(hostname.replace(/^\[|\]$/g, ""));
    return addresses.length > 0 && addresses.every(privateAddress);
  } catch {
    return false;
  }
}

/**
 * A server address as the person typed it: its origin (no path, query or
 * credentials) and how it would be reached. No scheme: this computer over
 * HTTP, any other host over HTTPS only. Empty or malformed: null.
 */
export function serverAddress(input: string): ServerAddress | null {
  const text = input.trim();
  if (!text) return null;
  const schemeGiven = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  let url: URL;
  try {
    url = new URL(schemeGiven ? text : `https://${text}`);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password) return null;
  const local = isLocal(url.origin);
  if (local && !schemeGiven) url = new URL(`http://${url.host}`);
  const privateHost = isPrivateHost(url.hostname);
  const transport: Transport = local ? "local" : url.protocol === "https:" ? "https" : privateHost ? "lan-http" : "public-http";
  return {origin: url.origin, transport, schemeGiven, privateHost};
}

/** serverAddress, with a split-DNS name resolving only to private addresses counted as the private network. */
export async function effectiveAddress(input: string): Promise<ServerAddress | null> {
  const address = serverAddress(input);
  if (address?.transport !== "public-http" || !(await resolvesPrivate(new URL(address.origin).hostname))) return address;
  return {...address, transport: "lan-http", privateHost: true};
}

/**
 * ``fence``: asked last, immediately before the request leaves (nothing else runs between its answer
 * and the send): ``false`` sends nothing (a ``failed`` refusal). A sign-in window's requests pass it, so
 * none goes out under a connection that was removed or re-paired since the window opened (AUDIT-1.0.16
 * R2-2). A request already sent cannot be recalled; one not yet sent never is.
 */
export type Fence = () => Promise<boolean>;

async function request(origin: string, path: string, init: RequestInit = {}, timeout = TIMEOUT_MS,
                       fence?: Fence): Promise<Response> {
  // Never plain HTTP across the internet, whatever asked (the transport rule's last guard).
  if ((await effectiveAddress(origin))?.transport === "public-http") throw new ServerError("insecure_refused");
  // The token goes only to a server proven to be the one that issued it, once it said it proves
  // itself (identity.ts, 1.0.8): every request that carries a token comes through here.
  const bearer = /^Bearer (.+)$/.exec((init.headers as Record<string, string> | undefined)?.["Authorization"] ?? "")?.[1];
  if (bearer) await proveIdentity(origin, bearer);
  if (fence && !(await fence())) throw new ServerError("failed");
  let response: Response;
  try {
    // No redirect is followed: DownloadPulse's API doesn't redirect, so one means something in
    // front of it (a sign-in page, a proxy): named for what it is (review, 2026-11-19).
    response = await fetch(reachedAt(origin) + path, {
      ...init, credentials: "omit", cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(timeout),
    });
  } catch {
    // Not reached: whatever answers next may be something else, so it proves itself again.
    forgetProofs(origin);
    // A TLS failure and an unreachable host look the same to fetch; an https
    // origin is named for the certificate case too (WS-E1 B6, PLAN D7).
    throw new ServerError(origin.startsWith("https:") ? "certificate" : "unreachable");
  }
  if (response.status >= 500) forgetProofs(origin);
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    forgetProofs(origin);
    throw new ServerError("blocked");
  }
  return response;
}

/** How long a server's proof stands for the requests that follow it (a sign-in is always proven anew). */
const PROOF_MS = 30_000;
const IDENTITY_PATH = "/api/browser/v1/identity";

/** Proofs this background has seen, by server and token digest: when, and the check itself (shared while it runs). */
const proven = new Map<string, {at: number; check: Promise<void>}>();

function forgetProofs(origin: string): void {
  for (const key of proven.keys()) if (key.startsWith(`${origin} `)) proven.delete(key);
}

/**
 * Before ``browserToken`` goes to ``origin``: when that server said it proves its identity
 * (identity.ts), it proves it now -- or did within PROOF_MS, with no failed request since; with
 * ``fresh``, now whatever it did before (a send carrying a sign-in). A proof that fails sends
 * nothing: the server counts as unreachable. Answers whether the server proved itself (false: it
 * never said it does, as DownloadPulse before 1.0.8, and the token goes as it always did).
 */
export async function proveIdentity(origin: string, browserToken: string, fresh = false): Promise<boolean> {
  const known = await knownIdentity(origin, browserToken);
  const trust = await keptTrust(origin, browserToken);
  if (!known && !trust) return false;
  const key = `${origin} ${known?.digest ?? trust!.tokenDigest}`;
  const kept = proven.get(key);
  if (!fresh && kept && Date.now() - kept.at < PROOF_MS) {
    await kept.check;
    return true;
  }
  const check = challenge(origin, known?.tokenId ?? trust!.tokenId, browserToken, trust);
  proven.set(key, {at: Date.now(), check});
  try {
    await check;
  } catch (error) {
    if (proven.get(key)?.check === check) proven.delete(key);
    throw error;
  }
  return true;
}

/**
 * Servers whose secured connection is proven now (AC-01: identity v2, by the trust key), and those
 * whose DownloadPulse no longer holds the connection's trust (a restored backup: it proves itself
 * only the older way). Only a proven secured connection is ever sent anything sensitive; a lost one
 * is offered "Secure connection" again and sends nothing sensitive until then.
 */
const securedNow = new Map<string, number>();
const trustLost = new Set<string>();

/** One identity check: a fresh nonce, no credential; anything but the right proof is refused. */
async function challenge(origin: string, tokenId: string, browserToken: string, trust: Trust | null): Promise<void> {
  const nonce = freshNonce();
  const response = await request(origin, IDENTITY_PATH, {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({token_id: tokenId, nonce, origin}),
  });
  // A sign-in demanded in front of it (an Authelia and the like) is named so, as for any request.
  if ([401, 403, 407].includes(response.status)) throw new ServerError("blocked");
  let body: Record<string, unknown> = {};
  try {
    body = response.ok ? await json(response) : {};
  } catch {
    body = {};
  }
  const proof = body["proof"];
  if (trust) {
    // A secured connection: only its trust key's proof, at its epoch, proves it.
    if (body["identity"] === 2 && body["epoch"] === trust.epoch
        && proof === (await trustProof(trust, trustOrigin(origin), nonce))) {
      securedNow.set(origin, Date.now());
      trustLost.delete(origin);
      return;
    }
    securedNow.delete(origin);
    // DownloadPulse that no longer holds this connection's trust (restored from a backup) proves
    // itself the older way: ordinary use only, until its person secures it again.
    if (typeof proof === "string" && proof === (await identityProof(browserToken, nonce, origin))) {
      trustLost.add(origin);
      return;
    }
    // Something answers as a secured DownloadPulse but cannot prove this connection -- its trust at
    // another epoch (an upgrade this browser never completed, review G9-R F1), or a proof that is
    // not this trust key's: nothing is sent, and it is named so (``trust_failed``: "can't be
    // verified", Connect again), never "unreachable", which it is not. Never a plaintext fallback.
    if (body["identity"] === 2) throw new ServerError("trust_failed");
    throw new ServerError("unreachable");
  }
  // A connection this browser never secured, which DownloadPulse holds secured (an upgrade whose
  // completion never arrived, G9-R NF-1): the same failure, and nothing sent.
  if (body["identity"] === 2) throw new ServerError("trust_failed");
  if (typeof proof !== "string" || proof !== (await identityProof(browserToken, nonce, origin))) {
    throw new ServerError("unreachable");
  }
}

/** Whether ``origin``'s DownloadPulse no longer holds this connection's trust (secure it again). */
export function secureLost(origin: string): boolean {
  return trustLost.has(origin);
}

/**
 * ``origin``'s secured connection for ``browserToken``, proven now (a fresh v2 proof); null when the
 * connection was never secured. A connection once secured whose DownloadPulse cannot prove it now
 * throws ``not_secured``: nothing sensitive goes to it, sealed or not -- never a plaintext fallback.
 */
export async function securedConnection(origin: string, browserToken: string): Promise<Trust | null> {
  const trust = await keptTrust(origin, browserToken);
  if (!trust) return null;
  await proveIdentity(origin, browserToken, true);
  if (!securedNow.has(origin)) throw new ServerError("not_secured");
  return trust;
}

/** A single-use nonce DownloadPulse issued for one sealed request (AC-01 P3). */
async function issuedNonce(origin: string, browserToken: string): Promise<string> {
  const response = await request(origin, "/api/browser/v1/trust/nonce", {
    method: "POST", headers: {...authorized(browserToken), "X-DP-Nonce": identifier()}});
  if (response.status === 401) throw await tokenRefused(response);
  // Its trust unreadable just now: failed, and the same request may go again (a fresh proof, a fresh
  // nonce); every other refusal here, trust lost included, is not secured, as before.
  if (!response.ok) {
    if ((await refusalIn(response)).retryable) throw new ServerError("failed", "failed", true);
    throw new ServerError("not_secured");
  }
  const nonce = (await json(response))["nonce"];
  if (typeof nonce !== "string") throw new ServerError("not_secured");
  return nonce;
}

/**
 * ``body`` to ``path`` sealed to the secured connection (the whole body, nothing beside it),
 * with this request's own nonce for DownloadPulse's authenticated answer. The ``nonce`` returned
 * is what that answer is bound to: this request's own nonce and the issued nonce its seal names
 * (``<own>.<issued>``), so an answer to one sealed request never verifies for another, whatever
 * travels beside it (AC-01 LI-A).
 */
async function sealedPost(origin: string, browserToken: string, trust: Trust, path: string, op: string, body: unknown,
                          resource = "", timeout = TIMEOUT_MS, fence?: Fence): Promise<{response: Response; nonce: string}> {
  const issued = await issuedNonce(origin, browserToken);
  const envelope = await seal(trust, body, op, trustOrigin(origin), issued, `POST ${path}`, resource);
  const nonce = identifier();
  const response = await request(origin, path, {
    method: "POST", headers: {...authorized(browserToken), "Content-Type": "application/json", "X-DP-Nonce": nonce},
    body: JSON.stringify({sealed: resource ? {...envelope, resource} : envelope}),
  }, timeout, fence);
  return {response, nonce: `${nonce}.${issued}`};
}

/**
 * The approval page for a pairing: ``verificationPath`` on ``origin`` itself, never another site
 * (1.0.8, EXT-3: ``@evil.example/x`` appended to the origin would name evil.example). Exactly one
 * leading slash, and the same origin once resolved; else null.
 */
export function approvalUrl(origin: string, verificationPath: string): string | null {
  if (!/^\/(?![/\\])/.test(verificationPath)) return null;
  try {
    // Opened where this server is reached (``reachedAt``): a sign-in there is never asked for at another listener.
    const url = new URL(verificationPath, reachedAt(origin));
    return url.origin === reachedAt(origin) ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * A refusal of the token by DownloadPulse itself -- its 401 names its own code -- as opposed to
 * a 401 from something in front of it (an Authelia or other sign-in proxy), which says nothing
 * about the token (1.0.3, review 2026-11-22: such a 401 forgot a token the server still held).
 * Only DownloadPulse's own refusal disconnects; anything else is "blocked", as a redirect is.
 */
async function tokenRefused(response: Response): Promise<ServerError> {
  try {
    const body: unknown = await response.json();
    if ((body as {code?: unknown} | null)?.code === "auth.unauthorized") return new ServerError("unauthorized");
  } catch {
    // not DownloadPulse's JSON
  }
  return new ServerError("blocked");
}

async function json(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  } catch {
    throw new ServerError("not_downloadpulse");
  }
}

/** DownloadPulse's refusal: its code, and whether the same request may go again. */
export interface Refusal { code: string; retryable: boolean }

/**
 * The one reading of a refusal's body (AUDIT-1.0.16 V6-1; AUDIT-1.0.17 N5): DownloadPulse's own refusal
 * ``{detail: {code, retryable}}`` first; else a secured connection's refusal before the route ran, its code
 * at the top level (``{detail: "…", code}``): trust lost is not secured, trust unreadable just now may go
 * again. Every other answer -- another top-level code, a body that is not DownloadPulse's, none -- failed.
 * Only codes are read: never the text, never kept.
 */
export function refusalOf(body: unknown): Refusal {
  const refused = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const detail = refused["detail"];
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    const code = (detail as Record<string, unknown>)["code"];
    return {code: typeof code === "string" ? code : "failed", retryable: (detail as Record<string, unknown>)["retryable"] === true};
  }
  if (refused["code"] === "browser.trust.lost") return {code: "not_secured", retryable: false};
  if (refused["code"] === "browser.trust.busy") return {code: "failed", retryable: true};
  return {code: "failed", retryable: false};
}

/** ``response``'s refusal, its body read once (``refusalOf``). */
async function refusalIn(response: Response): Promise<Refusal> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // no structured refusal
  }
  return refusalOf(body);
}

/**
 * What answers at ``origin``: DownloadPulse (its health endpoint says so),
 * something else, or nothing reachable (``unreachable`` / ``certificate``).
 */
export async function probe(origin: string): Promise<"downloadpulse" | "not_downloadpulse" | "unreachable" | "certificate" | "blocked"> {
  let response: Response;
  try {
    response = await request(origin, "/api/health");
  } catch (error) {
    if (error instanceof ServerError && (error.failure === "certificate" || error.failure === "blocked")) return error.failure;
    return "unreachable";
  }
  // DownloadPulse's health answers anyone: a sign-in demanded for it is something in front of it.
  if ([401, 403, 407].includes(response.status)) return "blocked";
  try {
    const body = response.ok ? await json(response) : {};
    return body["status"] === "ok" && typeof body["version"] === "string" ? "downloadpulse" : "not_downloadpulse";
  } catch {
    return "not_downloadpulse";
  }
}

export interface PairingStart {
  device_code: string;
  user_code: string;
  verification_path: string;
  /** ``verification_path`` on this server (approvalUrl): the page the approval tab opens. */
  approval_url: string;
  expires_in: number;
  interval: number;
}

/** DownloadPulse's answer to a secure pairing's start (AC-01): its commitment, compared in its window. */
export interface SecureStart {
  device_code: string; transaction_id: string; from_device: string; commitment: string;
  expires_in: number; interval: number;
}

/**
 * Start a pairing. With ``enroll`` (a Matrix start, trust.ts) DownloadPulse on this computer that
 * pairs securely answers with its commitment (``secure``); any other -- an older one, a server
 * installation -- pairs as before, with its approval page.
 */
export async function startPairing(origin: string, clientName: string, enroll?: unknown):
    Promise<PairingStart | {secure: SecureStart}> {
  const response = await request(origin, "/api/browser/v1/pairings", {
    method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({client_name: clientName, ...(enroll ? {enroll} : {})}),
  });
  // A current DownloadPulse admits this request from an extension, with no
  // credential. An older one refuses it before any route: Forbidden origin
  // (403), sign-in required (401), or no such route (404/405).
  if ([401, 403, 404, 405].includes(response.status)) throw new ServerError("too_old");
  if (!response.ok) {
    // A new DownloadPulse whose setup is not finished yet says so by its refusal's code.
    const refusal: unknown = await response.json().catch(() => null);
    if (refusal && typeof refusal === "object"
        && (refusal as Record<string, unknown>)["code"] === "browser.pairing.setup_incomplete") {
      throw new ServerError("setup_incomplete");
    }
    throw new ServerError("failed");
  }
  const body = await json(response);
  const secure = body["enroll"] as Record<string, unknown> | undefined;
  if (enroll && secure && typeof secure === "object") {
    if (!speaks(body["protocol"]) || typeof body["device_code"] !== "string" || secure["trust"] !== 1
        || typeof secure["transaction_id"] !== "string" || typeof secure["from_device"] !== "string"
        || typeof secure["commitment"] !== "string") {
      throw new ServerError("trust_failed");
    }
    return {secure: {device_code: body["device_code"], transaction_id: secure["transaction_id"],
      from_device: secure["from_device"], commitment: secure["commitment"],
      expires_in: Number(body["expires_in"]) || 600, interval: Math.max(2, Number(body["interval"]) || 2)}};
  }
  if (!speaks(body["protocol"]) || typeof body["device_code"] !== "string" || typeof body["user_code"] !== "string"
      || typeof body["verification_path"] !== "string") {
    throw new ServerError("too_old");
  }
  // An approval page anywhere but on this server is refused, and the pairing with it.
  const approval = approvalUrl(origin, body["verification_path"]);
  if (!approval) throw new ServerError("failed");
  return {
    device_code: body["device_code"], user_code: body["user_code"], verification_path: body["verification_path"],
    approval_url: approval,
    expires_in: Number(body["expires_in"]) || 600, interval: Math.max(2, Number(body["interval"]) || 2),
  };
}

/**
 * One step of a secure pairing or of securing a connection (AC-01): its JSON answer. With
 * ``browserToken``, the connection's own request (its upgrade), proven as every request is.
 */
export async function trustStep(origin: string, path: string, body: unknown, browserToken?: string):
    Promise<Record<string, unknown>> {
  const response = await request(origin, path, {
    method: "POST", headers: {"Content-Type": "application/json", ...(browserToken ? authorized(browserToken) : {})},
    body: JSON.stringify(body),
  });
  if (response.status === 401 && browserToken) throw await tokenRefused(response);
  if (response.status === 404 && !browserToken) return {status: "expired"};
  if (!response.ok) throw new ServerError(response.status === 409 ? "too_old" : "failed");
  return json(response);
}

export type PollAnswer =
  | {status: "pending" | "slow_down" | "denied" | "expired"}
  | {status: "approved"; token: string; token_id: string; label: string};

export async function pollPairing(origin: string, deviceCode: string): Promise<PollAnswer> {
  const response = await request(origin, "/api/browser/v1/pairings/poll", {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({device_code: deviceCode}),
  });
  if (!response.ok) throw new ServerError("failed");
  const body = await json(response);
  const status = body["status"];
  if (status === "approved" && typeof body["token"] === "string") {
    return {status, token: body["token"], token_id: String(body["token_id"] ?? ""), label: String(body["label"] ?? "")};
  }
  if (status === "pending" || status === "slow_down" || status === "denied" || status === "expired") return {status};
  throw new ServerError("failed");
}

export interface Session {
  /** Whether this DownloadPulse shows and takes a job's sign-in here (capabilities.input, 1.0.16 WS2.1). */
  input: boolean;
  /** Whether this DownloadPulse reads and takes the order of this browser's own downloads (capabilities.queue_order, 1.0.16 WS2.2). */
  queueOrder: boolean;
  /** Whether this DownloadPulse takes where a sent link's resource was asked for, to name it (capabilities.resource_naming, 1.0.17). */
  resourceNaming: boolean;
  token: {id: string; label: string};
  /**
   * ``correspondence``: which account of this DownloadPulse the token is (capabilities
   * .account_correspondence, 1.0.17; AUDIT-1.0.17 R2-1) -- an opaque value, the same across its
   * renames and re-pairing, never another account's; ``null`` from a DownloadPulse that names none
   * (older), or a value not of its form. Only ever the key of this browser's own local history
   * (history.ts): never sent anywhere, and no credential.
   */
  account: {display_name: string; correspondence: string | null};
  /** The person's appearance, by palette ID (a current DownloadPulse; absent from an older one). */
  appearance?: unknown;
  /** Whether this DownloadPulse takes the links' cookies (its session's capabilities.cookies, for links). */
  videoCookies: boolean;
  /** Whether this DownloadPulse takes the page a link came from (capabilities.referrer, for links; 1.0.2). */
  referrer: boolean;
  /**
   * Whether this DownloadPulse asks what links would need before they are sent (capabilities
   * .submission_intent: POST /api/browser/v1/links/intent, a links job's acquisition_scopes).
   * Without it the extension never offers the choice of scope or grouping: links go as before.
   */
  submissionIntent: boolean;
  /**
   * Whether this DownloadPulse answers its downloading jobs' live figures (capabilities.telemetry,
   * 1.0.15: GET /api/browser/v1/telemetry), which the open popup reads every 500 ms. Without it
   * the popup shows what the job listing says, as before.
   */
  telemetry: boolean;
  /** Whether this DownloadPulse (on this computer) secures a connection (capabilities.trust, AC-01). */
  trust: boolean;
  /** Whether this connection is secured: its trust kept here (trust.ts), and held by DownloadPulse. */
  secured: boolean;
}

/** An account correspondence as DownloadPulse makes one: 128 random bits, base64url (auth.accounts). */
const CORRESPONDENCE = /^[A-Za-z0-9_-]{22}$/;

/** The server's own account of this token: how a pairing is verified (L19). */
export async function readSession(origin: string, token: string): Promise<Session> {
  const response = await request(origin, "/api/browser/v1/session", {headers: {Authorization: `Bearer ${token}`}});
  if (response.status === 401) throw await tokenRefused(response);
  if (response.status === 404) throw new ServerError("too_old");
  if (!response.ok) throw new ServerError("failed");
  const body = await json(response);
  const token_ = body["token"] as Record<string, unknown> | undefined;
  const account = body["account"] as Record<string, unknown> | undefined;
  if (!speaks(body["protocol"]) || !token_ || !account) throw new ServerError("too_old");
  const capabilities = (body["capabilities"] ?? {}) as Record<string, unknown>;
  const tokenId = String(token_["id"] ?? "");
  // A DownloadPulse that proves its identity (1.0.8) is asked to before this token goes to it again.
  // Kept for a secured connection too (AC-01, review S7): an older build of this extension, if it is
  // ever put back, then still asks for that proof -- which DownloadPulse refuses for a secured
  // connection -- and so sends it nothing.
  const identity = Number(capabilities["identity"]) >= 1 && Boolean(tokenId);
  await rememberIdentity(origin, token, identity ? tokenId : null);
  const held = await everSecured(origin, token);
  return {token: {id: tokenId, label: String(token_["label"] ?? "")},
    account: {display_name: String(account["display_name"] ?? ""),
      correspondence: Number(capabilities["account_correspondence"]) >= 1
        && typeof account["correspondence"] === "string" && CORRESPONDENCE.test(account["correspondence"])
        ? account["correspondence"] : null},
    appearance: body["appearance"],
    // Only a DownloadPulse that says it takes the links' cookies (or referrer) is ever sent them:
    // an older one refuses a field it does not know. A sign-in goes to DownloadPulse on this
    // computer only over its secured connection (AC-01, D-T2/D-T8): never in the clear on loopback,
    // where anything may be listening.
    videoCookies: takesForLinks(capabilities["cookies"]) && (held || !isLocal(origin)),
    // Secured: kept here, and DownloadPulse says so too (a restored DownloadPulse holds no trust).
    trust: Number(capabilities["trust"]) >= 1, secured: held && capabilities["secured"] === true,
    referrer: takesForLinks(capabilities["referrer"]),
    submissionIntent: Number(capabilities["submission_intent"]) >= 1,
    telemetry: Number(capabilities["telemetry"]) >= 1,
    input: Number(capabilities["input"]) >= 1,
    queueOrder: Number(capabilities["queue_order"]) >= 1,
    resourceNaming: Number(capabilities["resource_naming"]) >= 1};
}

function takesForLinks(capability: unknown): boolean {
  const sources = (capability as {sources?: unknown} | undefined)?.sources;
  return Array.isArray(sources) && sources.includes("links");
}

/** One cookie as DownloadPulse takes it for a video (DebridPulse BROWSER_CLIENT.md, video sign-in). */
export interface Cookie {
  name: string; value: string; domain: string; path: string;
  secure: boolean; http_only: boolean; host_only: boolean;
  /** Unix seconds; null for a session cookie. */
  expires: number | null;
}

export type Source =
  // ``acquisition_scopes``: the person's answer, link by link, for a link that opens one video
  // inside its playlist ("item" or "collection"); sent beside the source, part of its identity.
  | {kind: "links"; links: string[]; acquisition_scopes?: Record<string, "item" | "collection">;
     /** Individual transfers for the one playlist this job adds: each video chosen becomes its own job. */
     grouping?: "individual";
     /** Where a link's resource was asked for, when the link is where it led (a browser download's
      *  redirected address): sent beside the source, to name it; not its identity. */
     resource_addresses?: Record<string, string>}
  | {kind: "magnet"; magnet: string}
  | {kind: "torrent"; filename: string; torrent_base64: string}
  | {kind: "nzb"; filename: string; nzb_base64: string}
  | {kind: "metalink"; filename: string; metalink_base64: string};

/** The longest address a links job's ``resource_addresses`` may name (core ``MAX_RESOURCE_ADDRESS``). */
export const MAX_RESOURCE_ADDRESS = 8192;

/**
 * ``address`` as a links job's ``resource_addresses`` may name it (AUDIT-1.0.17 R2-D2), else ``null``:
 * what DownloadPulse takes (core ``external/service.py``: at most 8192 characters, a link of its own
 * with a host and a valid port), and only http(s), as a browser download's is. DownloadPulse refuses
 * the WHOLE job for one it does not take, so one that is not so is never sent: the link goes alone.
 */
export function resourceAddress(address: string): string | null {
  if (!address || address.length > MAX_RESOURCE_ADDRESS || address !== address.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname || parsed.port === "0") return null;
  // The form the browser gives (``DownloadItem.url``): already serialized; anything else is not trusted to match.
  return parsed.href === address ? address : null;
}

/** The server's answer to a submission: accepted, or refused with its code. */
export type Submitted = {ok: true; id: string} | {ok: false; code: string; retryable: boolean};

/** One submission under one idempotency key (DebridPulse BROWSER_CLIENT.md §2a). */
export async function submitJob(origin: string, browserToken: string, key: string, source: Source,
                                displayName = "", cookies: Cookie[] = [], referrer = ""): Promise<Submitted> {
  // A secured connection (AC-01): the whole submission sealed -- links, files, page, cookies -- or,
  // when it cannot prove itself now, nothing at all (never a plaintext fallback).
  let trust: Trust | null;
  try {
    trust = await securedConnection(origin, browserToken);
  } catch (error) {
    if (error instanceof ServerError && error.failure === "not_secured") return {ok: false, code: "not_secured", retryable: false};
    throw error;
  }
  // A sign-in goes over HTTPS, or to DownloadPulse on this computer only over its secured
  // connection (D-T2, D-T8): never in the clear on loopback, whatever answers there.
  if (cookies.length && !trust && isLocal(origin)) cookies = [];
  // Elsewhere, a server that said it proves its identity proves it now, or nothing is sent (1.0.8).
  if (cookies.length && !trust) await proveIdentity(origin, browserToken, true);
  const scopes = source.kind === "links" ? source.acquisition_scopes : undefined;
  const grouping = source.kind === "links" ? source.grouping : undefined;
  const named = source.kind === "links" ? source.resource_addresses : undefined;
  const sent = source.kind === "links" ? {kind: "links", links: source.links} : source;
  const body = {idempotency_key: key, source: sent,
    ...(displayName ? {display_name: displayName.slice(0, 256)} : {}),
    ...(cookies.length ? {cookies} : {}), ...(referrer ? {referrer} : {}),
    ...(scopes && Object.keys(scopes).length ? {acquisition_scopes: scopes} : {}),
    ...(grouping ? {grouping} : {}),
    ...(named && Object.keys(named).length ? {resource_addresses: named} : {})};
  const timeout = source.kind === "links" || source.kind === "magnet" ? TIMEOUT_MS : UPLOAD_TIMEOUT_MS;
  const path = "/api/browser/v1/jobs";
  let nonce = "";
  let response: Response;
  if (trust) {
    try {
      ({response, nonce} = await sealedPost(origin, browserToken, trust, path, "jobs.submit", body, "", timeout));
    } catch (error) {
      // Refused at its nonce, before anything was sent: as the same refusal at the submission would be.
      if (error instanceof ServerError && error.failure === "not_secured") return {ok: false, code: "not_secured", retryable: false};
      if (error instanceof ServerError && error.retryable) return {ok: false, code: "failed", retryable: true};
      throw error;
    }
  } else {
    response = await request(origin, path, {
      method: "POST",
      headers: {"Content-Type": "application/json", Authorization: `Bearer ${browserToken}`},
      body: JSON.stringify(body),
    }, timeout);
  }
  if (response.ok) {
    let id = "";
    try {
      let answer: unknown = await response.json();
      // DownloadPulse's receipt, authenticated; one that is not is no receipt (the same key, sent
      // again, answers the same job).
      if (trust) answer = await verifiedAnswer(trust, "jobs.submit-receipt", trustOrigin(origin), nonce, `POST ${path}`, answer);
      const item = answer as {id?: unknown};
      id = typeof item.id === "string" ? item.id : "";
    } catch {
      if (trust) return {ok: false, code: "failed", retryable: true};
      id = "";
    }
    return {ok: true, id};
  }
  if (response.status === 401) {
    const refused = await tokenRefused(response);
    if (refused.failure !== "unauthorized") throw refused;
    return {ok: false, code: "unauthorized", retryable: false};
  }
  // Too large for DownloadPulse, or for something in front of it, whatever the body (1.0.8,
  // WS-A11): a request-size cap answers 413 with no refusal code of DownloadPulse's own.
  if (response.status === 413) return {ok: false, code: "source_too_large", retryable: false};
  // DownloadPulse's own refusal, or its secured connection's (``refusalOf``): trust unreadable just now
  // is tried again once with the same key.
  return {ok: false, ...(await refusalIn(response))};
}

/**
 * What sending ``links`` as one links job would ask the person (POST /api/browser/v1/links/intent;
 * nothing is submitted): how many items, each link that opens one video inside its playlist
 * (by its position, with its two choices) and each link that is itself a playlist. No answer, or
 * an answer that is not exactly one (``parseLinksIntent``), throws: the caller sends nothing.
 */
export interface LinksIntent { members: number; scoped: number[]; collections: number[] }

export async function linksIntent(origin: string, browserToken: string, links: string[]): Promise<LinksIntent> {
  // The same links a submission seals, sealed here too on a secured connection (AC-01 review B3).
  // Its answer, on a secured connection, is DownloadPulse's authenticated answer to this very
  // request (AC-01 LI-A): one that is not is no answer, and nothing is sent.
  const trust = await securedConnection(origin, browserToken);
  const path = "/api/browser/v1/links/intent";
  let nonce = "";
  let response: Response;
  if (trust) {
    ({response, nonce} = await sealedPost(origin, browserToken, trust, path, "links.intent", {links}));
  } else {
    response = await request(origin, path, {
      method: "POST",
      headers: {"Content-Type": "application/json", Authorization: `Bearer ${browserToken}`},
      body: JSON.stringify({links}),
    });
  }
  if (response.status === 401) throw await tokenRefused(response);
  // A DownloadPulse that says it asks, and then gives no answer, is never taken to ask nothing:
  // what it would have asked is unknown, so nothing is sent (the caller refuses): not secured when
  // its secured connection is lost, else failed.
  if (!response.ok) throw new ServerError((await refusalIn(response)).code === "not_secured" ? "not_secured" : "failed");
  let body: unknown;
  try {
    body = await json(response);
    if (trust) body = await verifiedAnswer(trust, "links.intent-answer", trustOrigin(origin), nonce, `POST ${path}`, body);
  } catch {
    throw new ServerError("failed");
  }
  const intent = parseLinksIntent(body, links.length);
  if (!intent) throw new ServerError("failed");
  return intent;
}

const SCOPES = ["item", "collection"];
const GROUPINGS = ["grouped", "individual"];

/**
 * The intent answer for ``count`` links, read strictly (B01): ``null`` unless it is exactly what
 * DownloadPulse says (``ApplicationService.submission_intent``). Its ``members`` are the links
 * sent, one each (a browser sends no alternate rows); each asked link is a position among them,
 * once, offering exactly the two scopes (Single video, Entire playlist), each once; each playlist
 * is a position, once; the groupings, when said, are known ones. Anything else is no answer --
 * never an empty question, never a reason to send as before.
 */
export function parseLinksIntent(body: unknown, count: number): LinksIntent | null {
  const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const position = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value < count;
  const distinct = (values: unknown[]): boolean => new Set(values).size === values.length;
  if (!record(body) || body["members"] !== count || !Number.isInteger(count) || count < 1) return null;
  const asks = body["links"];
  const collections = body["collections"];
  if (!Array.isArray(asks) || !Array.isArray(collections)) return null;
  const scoped: number[] = [];
  for (const ask of asks) {
    if (!record(ask) || !position(ask["index"]) || !Array.isArray(ask["choices"])) return null;
    const scopes = ask["choices"].map((choice) => (record(choice) ? choice["scope"] : undefined));
    if (scopes.length !== SCOPES.length || !distinct(scopes) || !scopes.every((scope) => SCOPES.includes(scope as string))) {
      return null;
    }
    scoped.push(ask["index"]);
  }
  if (!distinct(scoped) || !collections.every(position) || !distinct(collections)) return null;
  const groupings = body["groupings"];
  if (groupings !== undefined && (!Array.isArray(groupings) || !distinct(groupings)
      || !groupings.every((item) => GROUPINGS.includes(item as string)))) return null;
  return {members: count, scoped, collections: collections as number[]};
}

/** One of this browser's downloads, as DebridPulse reports it (BROWSER_CLIENT.md §2a). */
export interface Job {
  id: string;
  cursor: number;
  submitted_at: string | null;
  display_name: string;
  /** The transfer's title as DownloadPulse shows it (its Downloads list's own), once known. */
  name?: string | null;
  /** While ``name`` is provisional (the link's title is not read yet): the site it is on, ``null``
   *  when none is named. Absent from a DownloadPulse before 1.0.12 and once the title is known. */
  name_pending?: {site: string | null} | null;
  /** In ``name_pending``'s place once reading that title has definitively stopped without one
   *  (it failed, or the download was cancelled); a Retry that reads it again makes it
   *  ``name_pending`` again. Absent from a DownloadPulse before 1.0.15, whose ``name`` says it. */
  name_unavailable?: {site: string | null} | null;
  source: Record<string, unknown>;
  phase: "accepted" | "queued" | "processing" | "completed" | "failed" | "withdrawn";
  reason: string | null;
  actionability: string;
  paused_by: string | null;
  progress: {percent?: number | null; effective?: {percent?: number | null} | null} | null;
  estimate: {seconds: number | null; indeterminate: boolean} | null;
  /** The download's current speed, bytes/second, as its Downloads row shows it; ``null`` while
   *  DownloadPulse has no figure. Absent from a DownloadPulse before 1.0.13. */
  bytes_per_second?: number | null;
  /** A Pause now would discard the progress made (the download starts over): Pause is Stop,
   *  and asks first. Absent from a DownloadPulse before 1.0.12. */
  pause_discards_progress?: boolean;
  /** Paused, its Resume starts over (a Stop discarded its progress): Resume is Restart.
   *  Absent from a DownloadPulse before 1.0.12. */
  resume_restarts?: boolean;
}

/** A download still on its way: accepted, queued or being processed (the monitor follows it). */
export const unsettled = (job: Job): boolean => ["accepted", "queued", "processing"].includes(job.phase);
/** A download that is moving now: unsettled and not paused. The toolbar icon and the popup's
 *  server dot breathe while a server that answers has one. */
export const active = (job: Job): boolean => unsettled(job) && job.reason !== "paused";

export interface Listing { jobs: Job[]; next_cursor: number; more: boolean }

function authorized(browserToken: string): Record<string, string> {
  return {Authorization: `Bearer ${browserToken}`};
}

/** This browser's jobs changed after ``after`` (the change cursor). */
export async function listJobs(origin: string, browserToken: string, after: number): Promise<Listing> {
  const response = await request(origin, `/api/browser/v1/jobs?after=${Math.max(0, Math.floor(after))}&limit=100`,
    {headers: authorized(browserToken)});
  if (response.status === 401) throw await tokenRefused(response);
  if (!response.ok) throw new ServerError("failed");
  const body = await json(response);
  return {jobs: Array.isArray(body["jobs"]) ? body["jobs"] as Job[] : [],
    next_cursor: Number(body["next_cursor"]) || after, more: body["more"] === true};
}

/** One downloading job's live figures (GET /api/browser/v1/telemetry): its job view's own, read now. */
export type Live = Pick<Job, "id" | "progress" | "estimate" | "bytes_per_second">;

/**
 * The most live entries one answer is read for: DownloadPulse answers every downloading job of this
 * browser, which its active-job limit per browser (2000) bounds; nothing it answers is dropped here.
 */
const LIVE_MAX = 2000;
/** A live read is due again within a second: one that has not answered in 2 s has failed (and backs off). */
const LIVE_TIMEOUT_MS = 2_000;

/**
 * The live figures of this browser's jobs that are downloading now (1.0.15, ``capabilities.telemetry``).
 * Remote data: each entry is kept only with a string ID and a figure of the job view's own kinds.
 */
export async function readTelemetry(origin: string, browserToken: string): Promise<Live[]> {
  const response = await request(origin, "/api/browser/v1/telemetry", {headers: authorized(browserToken)}, LIVE_TIMEOUT_MS);
  if (response.status === 401) throw await tokenRefused(response);
  if (!response.ok) throw new ServerError("failed");
  const jobs = (await json(response))["jobs"];
  if (!Array.isArray(jobs)) throw new ServerError("failed");
  return jobs.slice(0, LIVE_MAX).flatMap((entry: unknown): Live[] => {
    const item = entry as Record<string, unknown> | null;
    if (!item || typeof item["id"] !== "string" || !item["id"] || item["id"].length > 128) return [];
    const rate = item["bytes_per_second"];
    const estimate = item["estimate"] as Live["estimate"] | undefined;
    const progress = item["progress"] as Live["progress"] | undefined;
    return [{id: item["id"],
      bytes_per_second: typeof rate === "number" && Number.isFinite(rate) && rate >= 0 ? rate : null,
      estimate: estimate && typeof estimate === "object" ? {seconds: typeof estimate.seconds === "number" && Number.isFinite(estimate.seconds) && estimate.seconds >= 0
        ? estimate.seconds : null,
        indeterminate: estimate.indeterminate === true} : null,
      progress: progress && typeof progress === "object" ? progress : null}];
  });
}

/** An advisory pause/resume, and DebridPulse's decision on it. */
export async function controlJob(origin: string, browserToken: string, id: string,
                                 kind: "pause" | "resume"): Promise<{disposition: string; reason: string}> {
  const response = await request(origin, `/api/browser/v1/jobs/${encodeURIComponent(id)}/controls`, {
    method: "POST", headers: {...authorized(browserToken), "Content-Type": "application/json"},
    body: JSON.stringify({kind, request_key: crypto.randomUUID()}),
  });
  if (response.status === 401) throw await tokenRefused(response);
  if (!response.ok) throw new ServerError("failed");
  const body = await json(response);
  return {disposition: String(body["disposition"] ?? ""), reason: String(body["reason"] ?? "")};
}

/** A playlist's choice of videos DownloadPulse holds a job at (B3-3): its own entries, by its own ids. */
export interface Selection {
  awaiting: boolean;
  /** Whether this browser may answer it (else it is chosen in DownloadPulse). */
  decidable: boolean;
  manifest_id: string;
  title: string | null;
  entries: {entry_id: string; name: string; size_bytes: number}[];
  selected_entry_ids: string[];
  source_truncated: boolean;
  source_total: number | null;
}

const NO_SELECTION: Selection = {awaiting: false, decidable: false, manifest_id: "", title: null, entries: [],
  selected_entry_ids: [], source_truncated: false, source_total: null};

/** The choice the job waits for, if any; an older DownloadPulse (no such route) has none. */
export async function readSelection(origin: string, browserToken: string, id: string): Promise<Selection> {
  const response = await request(origin, `/api/browser/v1/jobs/${encodeURIComponent(id)}/selection`, {
    headers: authorized(browserToken)});
  if (response.status === 401) throw await tokenRefused(response);
  if (response.status === 404 || response.status === 405) return NO_SELECTION;
  if (!response.ok) throw new ServerError("failed");
  const body = await json(response);
  if (body["awaiting"] !== true) return NO_SELECTION;
  const entries = Array.isArray(body["entries"]) ? body["entries"] as Record<string, unknown>[] : [];
  return {
    awaiting: true, decidable: body["decidable"] === true, manifest_id: String(body["manifest_id"] ?? ""),
    title: typeof body["title"] === "string" ? body["title"] : null,
    entries: entries.filter((entry) => typeof entry?.["entry_id"] === "string").map((entry) => ({
      entry_id: String(entry["entry_id"]), name: String(entry["name"] ?? ""),
      size_bytes: typeof entry["size_bytes"] === "number" ? entry["size_bytes"] : 0})),
    selected_entry_ids: Array.isArray(body["selected_entry_ids"]) ? (body["selected_entry_ids"] as unknown[]).map(String) : [],
    source_truncated: body["source_truncated"] === true,
    source_total: typeof body["source_total"] === "number" ? body["source_total"] : null,
  };
}

/** Answer it with DownloadPulse's own entries: "chosen", or why not (its refusal code). */
export async function chooseEntries(origin: string, browserToken: string, id: string, manifestId: string,
                                    entryIds: string[]): Promise<string> {
  const response = await request(origin, `/api/browser/v1/jobs/${encodeURIComponent(id)}/selection`, {
    method: "POST", headers: {...authorized(browserToken), "Content-Type": "application/json"},
    body: JSON.stringify({manifest_id: manifestId, entry_ids: entryIds}),
  });
  if (response.status === 401) throw await tokenRefused(response);
  if (response.ok) return "chosen";
  return (await refusalIn(response)).code;
}

/** Remove: withdraw this browser's request. */
export async function withdrawJob(origin: string, browserToken: string, id: string, fence?: Fence): Promise<void> {
  const response = await request(origin, `/api/browser/v1/jobs/${encodeURIComponent(id)}/withdraw`, {
    method: "POST", headers: authorized(browserToken),
  }, TIMEOUT_MS, fence);
  if (response.status === 401) throw await tokenRefused(response);
  if (!response.ok) throw new ServerError("failed");
}

/**
 * Open DownloadPulse, for the installed desktop application: it brings its
 * own window forward. True when it will; false for a server (it has no
 * window), an older DownloadPulse, or any failure -- the page is opened instead.
 */
export async function showApplication(origin: string, browserToken: string): Promise<boolean> {
  try {
    const response = await request(origin, "/api/browser/v1/application/show", {method: "POST", headers: authorized(browserToken)});
    return response.ok && (await json(response))["desktop"] === true;
  } catch {
    return false;
  }
}

/** The extension's Disconnect: this browser's token revokes itself on the server. */
/**
 * This browser's access revoked on the server (Disconnect): ``revoked``, or ``already`` when
 * DownloadPulse itself refuses the token (removed there before). Anything else -- no answer, a
 * time-out, a certificate error, something in front of DownloadPulse answering, a server error --
 * throws: nothing is known to be revoked (WS-X1: the person then chooses what happens).
 */
export async function disconnectBrowser(origin: string, browserToken: string): Promise<"revoked" | "already"> {
  const response = await request(origin, "/api/browser/v1/session", {method: "DELETE", headers: authorized(browserToken)});
  if (response.status === 401) {
    const refused = await tokenRefused(response);
    if (refused.failure === "unauthorized") return "already";
    throw refused;
  }
  // DownloadPulse's own refusal that this browser is not there (since 1.0.0, code
  // account.browser_token_not_found): already removed there. Any other 404 -- a proxy's page, another
  // JSON service, a framework's generic "Not Found" -- says nothing about this browser.
  if (response.status === 404) {
    const body = await response.json().catch(() => null);
    if ((body as {code?: unknown} | null)?.code === "account.browser_token_not_found") return "already";
    throw new ServerError("failed");
  }
  if (!response.ok) throw new ServerError("failed");
  return "revoked";
}

/** The question DownloadPulse holds a job at (1.0.16, WS2.1): its own public descriptor, as the app shows it. */
export interface InputChallenge {
  id: string;
  generation: number;
  subject: string;
  reason: string;
  methods: {method: string; fields: {name: string; required: boolean}[]}[];
  facts: {name: string; value: string}[];
  authority: string;
  /** The server an answer is used to sign in to (DownloadPulse's canonical recipient, a bare origin), "" when
   *  it can't say. */
  recipient: string;
  /** This presentation of the question (input_required.challenge_binding): an answer echoes it, and
   *  DownloadPulse takes it only while it is still the question's own. */
  binding: string;
}

/** A job's sign-in: nothing waiting; waiting but answered in DownloadPulse; or the question itself. */
export type InputQuestion = {awaiting: false} | {awaiting: true; decidable: false}
  | {awaiting: true; decidable: true; challenge: InputChallenge};

function challengeOf(value: unknown): InputChallenge | null {
  const item = value as Record<string, unknown> | null;
  if (!item || typeof item["id"] !== "string" || typeof item["generation"] !== "number" || !Array.isArray(item["methods"])) {
    return null;
  }
  const methods = (item["methods"] as Record<string, unknown>[]).filter((method) => typeof method?.["method"] === "string")
    .map((method) => ({method: String(method["method"]), fields: (Array.isArray(method["fields"]) ? method["fields"] : [])
      .filter((field: Record<string, unknown>) => typeof field?.["name"] === "string")
      .map((field: Record<string, unknown>) => ({name: String(field["name"]), required: field["required"] === true}))}));
  const facts = (Array.isArray(item["facts"]) ? item["facts"] as Record<string, unknown>[] : [])
    .filter((fact) => typeof fact?.["name"] === "string").map((fact) => ({name: String(fact["name"]), value: String(fact["value"] ?? "")}));
  return {id: item["id"], generation: item["generation"], subject: String(item["subject"] ?? ""),
    reason: String(item["reason"] ?? ""), methods, facts, authority: String(item["authority"] ?? ""),
    recipient: typeof item["recipient"] === "string" ? item["recipient"].trim() : "",
    binding: typeof item["binding"] === "string" ? item["binding"] : ""};
}

/** The sign-in a job waits for, if any; an older DownloadPulse (no such route) has none. */
export async function readInput(origin: string, browserToken: string, id: string, fence?: Fence): Promise<InputQuestion> {
  // A secured connection asks only what it can verify DownloadPulse asked (AC-01 P4).
  const trust = await securedConnection(origin, browserToken);
  const path = `/api/browser/v1/jobs/${encodeURIComponent(id)}/input`;
  const nonce = identifier();
  const response = await request(origin, path, {
    headers: {...authorized(browserToken), ...(trust ? {"X-DP-Nonce": nonce} : {})}}, TIMEOUT_MS, fence);
  if (response.status === 401) throw await tokenRefused(response);
  if (response.status === 404 || response.status === 405) return {awaiting: false};
  if (!response.ok) throw new ServerError("failed");
  let body = await json(response);
  if (trust) {
    try {
      body = (await verifiedAnswer(trust, "input-challenge", trustOrigin(origin), nonce, `GET ${path}`, body)) as Record<string, unknown>;
    } catch {
      throw new ServerError("not_secured");
    }
  }
  if (body["awaiting"] !== true) return {awaiting: false};
  const challenge = body["decidable"] === true ? challengeOf(body["challenge"]) : null;
  return challenge ? {awaiting: true, decidable: true, challenge} : {awaiting: true, decidable: false};
}

/**
 * Whether a sign-in may go to ``origin`` now: over HTTPS (its certificate proves the server), or to
 * DownloadPulse on this computer once it has proven, now, that it is the one that issued this
 * browser's token (identity.ts, 1.0.8). Never over plain HTTP on a network, and never to a local
 * address that cannot prove itself -- an older DownloadPulse, or something else listening there.
 */
export async function signInMaySend(origin: string, browserToken: string): Promise<boolean> {
  try {
    if (new URL(origin).protocol === "https:") return true;
  } catch {
    return false;
  }
  if (!isLocal(origin)) return false;
  // On this computer, only over the secured connection, proven now (AC-01, D-T2/D-T8).
  try {
    return (await securedConnection(origin, browserToken)) !== null;
  } catch {
    return false;
  }
}

/**
 * Answer the job's question: ``"accepted"`` (received; the question closes when DownloadPulse says
 * so), ``"insecure"`` (nothing was sent: this connection may not carry a sign-in), or DownloadPulse's
 * refusal code. ``fields`` are only the method's own; nothing of them is kept here.
 */
export async function answerInput(origin: string, browserToken: string, id: string, challenge: InputChallenge,
                                  method: string, fields: Record<string, string>, fence?: Fence): Promise<string> {
  if (!(await signInMaySend(origin, browserToken))) return "insecure";
  const path = `/api/browser/v1/jobs/${encodeURIComponent(id)}/input`;
  const answer = {challenge_id: challenge.id, generation: challenge.generation, binding: challenge.binding, method, ...fields};
  // On this computer: sealed to this very question (its ID and generation) and connection (AC-01 P4).
  const trust = isLocal(origin) ? await securedConnection(origin, browserToken) : null;
  let nonce = "";
  let response: Response;
  if (trust) {
    try {
      ({response, nonce} = await sealedPost(origin, browserToken, trust, path, "jobs.input", answer,
        `${challenge.id}|${challenge.generation}`, 30_000, fence));
    } catch (error) {
      // Its secured connection lost at the nonce: nothing was sent, as when it cannot prove itself.
      if (error instanceof ServerError && error.failure === "not_secured") return "insecure";
      throw error;
    }
  } else {
    response = await request(origin, path, {
      method: "POST", headers: {...authorized(browserToken), "Content-Type": "application/json"},
      body: JSON.stringify(answer),
    }, 30_000, fence);
  }
  if (response.status === 401) throw await tokenRefused(response);
  if (response.ok) {
    if (!trust) return "accepted";
    try {
      const verdict = await verifiedAnswer(trust, "input-verdict", trustOrigin(origin), nonce, `POST ${path}`,
        await response.json()) as {accepted?: unknown};
      return verdict.accepted === true ? "accepted" : "failed";
    } catch {
      return "failed";
    }
  }
  // DownloadPulse's refusal (``refusalOf``). Its secured connection lost: nothing was taken, as when it
  // cannot prove itself ("insecure"). Unreadable just now: failed -- an answer is never sent again by itself.
  const refused = await refusalIn(response);
  return refused.code === "not_secured" ? "insecure" : refused.code;
}

/**
 * The order an answer names, whole or not at all (``null``): with an entry that is no download's ID, what is
 * left of it is not DownloadPulse's order, and least of all an empty one.
 */
function orderIn(answer: Record<string, unknown>): string[] | null {
  const jobs = answer["jobs"];
  return Array.isArray(jobs) && jobs.every((item) => typeof item === "string") ? jobs as string[] : null;
}

/**
 * This browser's downloads its person may place, first first (1.0.16, WS2.2). Asked only of a DownloadPulse
 * whose session says it offers one (``queueOrder``), so a 404 or 405 is something else's answer: a failed read.
 */
export async function readQueue(origin: string, browserToken: string): Promise<string[]> {
  const response = await request(origin, "/api/browser/v1/queue", {headers: authorized(browserToken)});
  if (response.status === 401) throw await tokenRefused(response);
  if (!response.ok) throw new ServerError("failed");
  const jobs = orderIn(await json(response));
  if (!jobs) throw new ServerError("failed");
  return jobs;
}

/** Place them in ``order`` (``expected``: the order shown): the order now, or ``null`` when it moved since or the answer names none. */
export async function reorderQueue(origin: string, browserToken: string, order: string[],
                                   expected: string[]): Promise<string[] | null> {
  const response = await request(origin, "/api/browser/v1/queue", {
    method: "POST", headers: {...authorized(browserToken), "Content-Type": "application/json"},
    body: JSON.stringify({order, expected}),
  });
  if (response.status === 401) throw await tokenRefused(response);
  if (response.status === 409) return null;
  if (!response.ok) throw new ServerError("failed");
  return orderIn(await json(response));
}
