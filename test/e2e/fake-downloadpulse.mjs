// SPDX-License-Identifier: GPL-2.0-or-later
// A fake DownloadPulse speaking the browser pairing contract (DebridPulse
// BROWSER_CLIENT.md §1-2), for the onboarding tests. A test sets ``mode``
// and answers the pending pairing as a person would on the server.
import http from "node:http";
import {createHash, createHmac, randomBytes} from "node:crypto";
import {
  IDENTIFIER, NONCE_SECONDS, NonceStore, TRUST_VERSION, TrustRefused, agree, answerMac, canonicalJson, commitment,
  completionMac, identifier, identityProof as trustIdentityProof, keyMacs, newKeyPair, openSealed, releaseToken,
  sasNumbers, sealAad, startContent, trustRoot, verifyKeyMacs,
} from "./fake-trust.mjs";

/** One of DownloadPulse's refusals (a DisplayError), thrown from deep in a route and sent as it is. */
class Refusal extends Error {
  constructor(status, detail, code) {
    super(detail);
    this.status = status;
    this.code = code;
  }
}
const refused = (error) => new Refusal(error instanceof TrustRefused && error.code === "browser.trust.unsupported" ? 422 : 400,
  error.message, error.code);
const notFound = () => new Refusal(404, "This connection request has expired or was already answered.", "browser.pairing.not_found");

// DownloadPulse's own refusal of a token (auth/middleware.py _unauthorized): its code is what tells it
// apart from a sign-in proxy's 401 in front of it.
const DP_UNAUTHORIZED = {detail: "Unauthorized", code: "auth.unauthorized", params: {}};

/**
 * DownloadPulse's identity proof (1.0.8, BROWSER_CLIENT.md 2c): HMAC-SHA256 keyed by the token's
 * SHA-256 over the context, the nonce and the address as the extension knows it.
 */
export function identityProof(token, nonce, origin) {
  return createHmac("sha256", createHash("sha256").update(token).digest())
    .update(`downloadpulse.browser/identity/1\n${nonce}\n${origin}`).digest("hex");
}

/**
 * ``identity``: this fake proves its identity (a 1.0.8 DownloadPulse); false, an older one that
 * never says it does. ``identityToken``: the token whose digest it proves with -- another than
 * the one it issued is an impostor that does not know the key.
 */
/**
 * ``secure`` (AC-01, design S): this fake is DownloadPulse on this computer that secures its
 * connections -- a secure pairing for an extension's start that carries ``enroll``, the in-place
 * upgrade (``/trust/*``), identity v2, issued nonces, sealed requests and authenticated answers, as
 * backend/auth/browser_trust.py, browser_pairing.py and api/browser_routes.py do. Off: one that
 * cannot (a server installation, an older DownloadPulse), which pairs as before and to which the
 * extension sends no sign-in or cookie on loopback (D-T2). ``trust``: the trust a connection already
 * holds here ({tokenId, epoch, root}, from ``heldTrust`` of an earlier instance: DownloadPulse
 * restarted keeps it on the token's row). ``trustOrigin``: the one origin every sealed and
 * authenticated message names -- the Local Port as the extension knows it (local.mjs maps that
 * address to this fake's own port; nothing is ever opened on it).
 *
 * ``trustLost`` (with ``trust``): DownloadPulse keeps the connection's epoch but can no longer recover
 * its key (B2: a restored backup, or an unreadable wrapping key) -- as accounts.browser_trust raises
 * TrustUnavailable: identity is answered with the v1 proof only, the session says ``secured: false``,
 * and every secured route and nonce is refused ``409 browser.trust.lost`` (browser_routes._secured).
 * Securing it again (``/trust/*``) completes as any upgrade does. ``forgeIdentity``: an epoch at which
 * something answering here says ``identity: 2`` with a proof that is not that trust's (it does not
 * hold the trust key) -- once the connection holds another epoch, the right proof again.
 */
export async function fakeDownloadPulse({port = 0, mode = "current", identity = true, identityToken = "dp_fake-token",
  verificationPath = null, secure = false, trust = null, trustOrigin = "http://127.0.0.1:8095", trustLost = false,
  forgeIdentity = null} = {}) {
  const state = {mode, pairings: new Map(), lastClientName: "", sessionAuth: [], jobs: [], refuse: null, refusedNaming: 0, refusedKeys: [],
    views: new Map(), seq: 0, listPolls: [], controls: [], declineControl: null,
    desktop: false, shows: 0, down: false, keys: new Map(), dropNext: false, submits: 0, videoCookies: true, referrer: true,
    settleAs: null, hang: false, removedThere: false, proxy401: false, proxied: 0, failPolls: 0, unlisted: false, hidden: new Set(),
    appearance: {mode: "dark", dark_palette: "debridpulse-dark", light_palette: "debridpulse-light"},
    identity, identityToken, verificationPath, identityChecks: [], requests: [],
    // ``correspondence``: the account's own opaque value, named in the session as a 1.0.17
    // DownloadPulse does (``account_correspondence``); ``null``: an older one, naming none.
    correspondence: null,
    // ``submissionIntent``: a DownloadPulse that asks what links need before they are sent
    // (capabilities.submission_intent, POST /api/browser/v1/links/intent); off, an older one.
    submissionIntent: false, intents: [],
    // ``intentFails``: it says it asks, then answers the question with "error" (500), "malformed" (200, no
    // answer), "nested" (200, asking a position that was never sent), or refuses it for its secured
    // connection as DownloadPulse's ``_secured`` does: "lost" (409 browser.trust.lost) or "busy" (503
    // browser.trust.busy), each code at the top level (AUDIT-1.0.17 N5).
    intentFails: null,
    // ``telemetry``: a DownloadPulse 1.0.15 that reads its downloading jobs' figures now
    // (capabilities.telemetry, GET /api/browser/v1/telemetry); off, an older one. ``live`` holds
    // each job's figures as read now -- moved by ``setLive``, never advancing the listing's cursor,
    // as a speed alone never does there -- and ``telemetryReads`` when each read came.
    telemetry: false, live: new Map(), telemetryReads: [],
    // Its telemetry alone impaired (B01, B02): ``telemetryDelay`` ms before it answers (longer than the
    // extension waits: unanswered), or ``telemetryFail`` (a 500) -- its listing unaffected.
    telemetryDelay: 0, telemetryFail: false,
    // ``selections``: a playlist's choice of videos a job waits for (B3-3), by job ID, as DownloadPulse's
    // GET .../selection says it; ``chosen`` each answer it took; ``chooseRefuse`` a refusal code to answer with.
    selections: new Map(), chosen: [], chooseRefuse: null,
    // 1.0.16 (WS2.1): ``input`` -- it shows a job's sign-in to this browser (capabilities.input);
    // ``challenges`` the question each job is held at (GET .../input's answer, by job ID); ``answers`` each
    // answer it took (kept by the fake only, to be checked); ``inputVerdict`` what it makes of the next one:
    // "accept" (the job goes on) or "reject" (asked again: the next generation); ``inputRefuse`` a refusal code.
    input: false, challenges: new Map(), answers: [], inputVerdict: "accept", inputRefuse: null,
    // 1.0.16 (WS2.2): ``queueOrder`` -- it orders this browser's own downloads (capabilities.queue_order);
    // ``queue`` the movable ones, first first; ``moves`` each order it was asked for.
    queueOrder: false, queue: [], moves: [],
    // ``held``: requests that wait for their answer until the test lets them go (``hold``), by name ("jobs" its
    // listing, "queue" its order): what is so at that moment is answered. ``waiting`` how many wait now.
    // ``queueReads`` each time the order was asked for; ``queueFail`` it cannot be read just now (a 500).
    held: {}, waiting: {jobs: 0, queue: 0}, queueReads: 0, queueFail: false,
    // AC-01 (``secure``): ``trusts`` each connection's trust by token ID ({epoch, root}); ``exchanges``
    // each secure pairing (by device code) and upgrade (``upgrade:<token ID>``) in progress; ``nonces``
    // the issued single-use nonces; ``trustRefusals`` every sealed or trust request refused (its code).
    secure, trustOrigin, trusts: new Map(trust && !trustLost ? [[trust.tokenId, {epoch: trust.epoch, root: trust.root}]] : []),
    // ``lostTrust``: token IDs whose trust epoch is kept but whose key is unrecoverable here (``trustLost``).
    lostTrust: new Set(trust && trustLost ? [trust.tokenId] : []), forgeIdentity,
    exchanges: new Map(), nonces: new NonceStore(), trustRefusals: []};
  const held = async (name) => {
    if (!state.held[name]) return;
    state.waiting[name] += 1;
    await state.held[name];
    state.waiting[name] -= 1;
  };
  // A job's public view (DebridPulse BROWSER_CLIENT.md §2a), moved by ``setJob``.
  const touch = (view) => { view.cursor = ++state.seq; state.views.set(view.id, view); return view; };
  // DownloadPulse's ``binding`` of a question (input_required.challenge_binding): everything a decision is
  // about -- id, generation, recipient, reason, methods, server identity. Here a readable stand-in.
  const bindingOf = (challenge) => JSON.stringify([challenge.id, challenge.generation, challenge.recipient ?? "",
    challenge.reason, challenge.methods.map((item) => item.method),
    challenge.facts.find((fact) => fact.name === "server_identity_fingerprint")?.value ?? ""]);
  // ── AC-01: secure pairing, upgrade, sealed requests (api/browser_routes.py, auth/browser_pairing.py) ──
  const BEARER = "Bearer dp_fake-token";
  const TOKEN_ID = "tok-1", LABEL = "Laptop-Chrome";
  /** A new exchange, this fake the accept sender: its key committed to before it sees the extension's. */
  const newExchange = (kind, content, extra) => {
    const pair = newKeyPair();
    return {kind, content, origin: state.trustOrigin, privateKey: pair.privateKey, acceptKey: pair.publicKey,
      acceptDevice: identifier(), commitment: commitment(pair.publicKey, content), ref: identifier(), status: "pending",
      agreement: null, sas: null, extensionMac: null, failed: false, result: null, lastPoll: -1e9, ...extra};
  };
  /** browser_pairing.exchange_keys: once per exchange; a second key, or an invalid one, ends it. */
  const exchangeKeys = (exchange, key) => {
    if (!exchange || exchange.status !== "pending") throw notFound();
    if (exchange.agreement || exchange.failed) {
      exchange.failed = true;
      throw notFound();
    }
    try {
      exchange.agreement = agree(exchange.privateKey, exchange.acceptKey, key, {start: false, ownDevice: exchange.acceptDevice,
        peerDevice: String(exchange.content.from_device), transaction: exchange.content.transaction_id});
      exchange.sas = sasNumbers(exchange.agreement);
    } catch (error) {
      if (!(error instanceof TrustRefused)) throw error;
      exchange.failed = true;
      throw notFound();
    }
    return {key: exchange.acceptKey};
  };
  /** browser_pairing._complete: the verified, approved exchange made durable; its answer. */
  const complete = (exchange) => {
    const root = trustRoot(exchange.agreement), epoch = identifier();
    const answer = {status: "approved", mac: keyMacs(exchange.agreement, false), epoch, token_id: TOKEN_ID, label: LABEL};
    if (exchange.kind === "pairing") {
      answer.token = releaseToken(root, exchange.content.transaction_id, exchange.origin, TOKEN_ID, epoch, "dp_fake-token");
    } else {
      state.nonces.forget(TOKEN_ID);
    }
    state.trusts.set(TOKEN_ID, {epoch, root});
    state.lostTrust.delete(TOKEN_ID);
    answer.complete = completionMac(root, exchange.content.transaction_id, exchange.origin, TOKEN_ID, epoch, LABEL, exchange.kind);
    return answer;
  };
  /** browser_pairing.confirm: the extension's MAC; pending until the window's approval, then the completed answer. */
  const confirm = (key, mac) => {
    const exchange = state.exchanges.get(key);
    if (!exchange) return {status: "expired"};
    if (exchange.failed || !exchange.agreement) {
      exchange.failed = true;
      return {status: "failed"};
    }
    if (exchange.status === "denied") {
      state.exchanges.delete(key);
      return {status: "denied"};
    }
    if (exchange.extensionMac === null) {
      if (verifyKeyMacs(exchange.agreement, mac, true)) exchange.extensionMac = JSON.stringify(mac);
      else exchange.failed = true;
    } else if (JSON.stringify(mac) !== exchange.extensionMac) exchange.failed = true;
    if (exchange.failed) return {status: "failed"};
    const now = performance.now() / 1000;
    if (now - exchange.lastPoll < 2 && exchange.result === null) {
      exchange.lastPoll = now;
      return {status: "slow_down", interval: 2};
    }
    exchange.lastPoll = now;
    if (exchange.status === "approved" && exchange.result === null) exchange.result = complete(exchange);
    return exchange.result ? {...exchange.result} : {status: "pending", interval: 2};
  };
  /** browser_routes.Secured: this token's secured connection (null: an unsecured one), and its request nonce. */
  const securedFor = (req) => {
    const held = req.headers.authorization === BEARER ? state.trusts.get(TOKEN_ID) : undefined;
    if (!held && req.headers.authorization === BEARER && state.lostTrust.has(TOKEN_ID)) {
      throw new Refusal(409, "DownloadPulse no longer holds this browser's secure connection. Secure it again in the extension.",
        "browser.trust.lost");
    }
    if (!held) return null;
    const nonce = req.headers["x-dp-nonce"] ?? "";
    if (!IDENTIFIER.test(nonce)) {
      throw new Refusal(400, "A secured connection's request needs its nonce.", "browser.trust.nonce_required");
    }
    return {tokenId: TOKEN_ID, epoch: held.epoch, root: held.root, nonce, sealedNonce: "",
      methodPath: `${req.method} ${req.url.split("?")[0]}`};
  };
  /** Secured.open: the one sealed envelope, its nonce consumed first, then authenticated; every failure one refusal. */
  const openEnvelope = (secured, body, op, resource = "") => {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join() !== "sealed"
        || !body.sealed || typeof body.sealed !== "object" || Array.isArray(body.sealed)) {
      throw new Refusal(409, "This connection is secured: DownloadPulse accepts this only sealed.", "browser.trust.sealed_required");
    }
    const envelope = body.sealed;
    if (envelope.v !== 1 || envelope.epoch !== secured.epoch || !state.nonces.consume(envelope.nonce, secured.tokenId, secured.epoch)) {
      throw refused(new TrustRefused());
    }
    const aad = sealAad(op, state.trustOrigin, secured.tokenId, secured.epoch, envelope.nonce, secured.methodPath, resource);
    let opened;
    try {
      opened = JSON.parse(openSealed(secured.root, envelope, aad).toString("utf8"));
    } catch {
      throw refused(new TrustRefused());
    }
    if (!opened || typeof opened !== "object" || Array.isArray(opened)) throw refused(new TrustRefused());
    secured.sealedNonce = envelope.nonce;
    return opened;
  };
  /** Secured.answer: ``content`` authenticated for this request (``<own>.<issued>`` when it was sealed). */
  const authenticated = (secured, kind, content) => {
    const payload = canonicalJson(content, true);
    const bound = secured.sealedNonce ? `${secured.nonce}.${secured.sealedNonce}` : secured.nonce;
    return {payload, auth: {v: 1, epoch: secured.epoch,
      mac: answerMac(secured.root, kind, state.trustOrigin, secured.tokenId, secured.epoch, bound, secured.methodPath, payload)}};
  };
  const route = async (req, res) => {
    let body = await new Promise((resolve) => {
      let data = "";
      req.on("data", (chunk) => { data += chunk; });
      req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    });
    const send = (status, value, type = "application/json") => {
      res.writeHead(status, {"Content-Type": type});
      res.end(type === "application/json" ? JSON.stringify(value) : value);
    };
    const url = new URL(req.url, "http://fake");
    // Every request, with what it carried: the identity tests look for a token or a sign-in.
    // ``sent``: the body's own top-level keys as they travelled (``["sealed"]``: nothing beside the envelope);
    // ``cookies`` counts those carried, opened from the envelope when it was sealed.
    const record = {method: req.method, path: url.pathname, authorization: req.headers.authorization ?? null,
      cookies: Array.isArray(body.cookies) ? body.cookies.length : 0,
      sent: body && typeof body === "object" ? Object.keys(body) : []};
    state.requests.push(record);
    /** A sealed body, opened (a refusal otherwise), and what it carried recorded. */
    const opened = (secured, op, resource = "") => {
      const plain = openEnvelope(secured, body, op, resource);
      record.sealed = op;
      record.cookies = Array.isArray(plain.cookies) ? plain.cookies.length : 0;
      return plain;
    };
    // ``hang``: an address that never answers (the connection is taken, nothing comes back).
    if (state.hang) return;
    if (state.mode === "not-downloadpulse") return send(200, "<html>a router</html>", "text/html");
    // ``proxy``: a sign-in gate in front of DownloadPulse, redirecting everything to its login.
    if (state.mode === "proxy") { res.writeHead(302, {Location: "/login"}); return res.end(); }
    // ``down``: answering, but not DownloadPulse's API (as a stopped or restarting server's proxy would).
    if (state.down && url.pathname.startsWith("/api/browser/v1/")) return send(503, {detail: "Service Unavailable"});
    // ``proxy401``: a sign-in proxy (Authelia and the like) in front, answering 401 with its own page.
    if (state.proxy401 && url.pathname.startsWith("/api/browser/v1/") && !url.pathname.startsWith("/api/browser/v1/pairings")) {
      state.proxied += 1;
      return send(401, "<html>Sign in to continue</html>", "text/html");
    }
    // ``failPolls``: that many pairing polls fail in transit (a restarting proxy), then they answer again.
    if (state.failPolls > 0 && url.pathname === "/api/browser/v1/pairings/poll") {
      state.failPolls -= 1;
      return send(502, "<html>Bad Gateway</html>", "text/html");
    }
    if (url.pathname === "/api/health") return send(200, {status: "ok", version: "1.0.14"});
    if (url.pathname === "/") return send(200, "<html><body>approval page</body></html>", "text/html");
    if (url.pathname === "/api/browser/v1/pairings" && req.method === "POST") {
      if (state.mode === "too-old") return send(404, {detail: "Not Found"});
      // An older DownloadPulse refuses an extension origin before routing.
      if (state.mode === "forbidden-origin") return send(403, "Forbidden origin", "text/plain");
      // ``setup-incomplete``: a new DownloadPulse whose setup is not finished (api/browser_routes.py).
      if (state.mode === "setup-incomplete") {
        return send(409, {detail: "Finish setting up DownloadPulse first, then connect again.",
          code: "browser.pairing.setup_incomplete", params: {}});
      }
      state.lastClientName = body.client_name;
      // A secure pairing (AC-01): this fake's commitment, compared and approved in its own window. One
      // that cannot secure (``secure`` off) ignores ``enroll`` and pairs as before.
      if (state.secure && body.enroll !== undefined && body.enroll !== null) {
        let content;
        try {
          content = startContent(body.enroll);
        } catch (error) {
          throw refused(error);
        }
        const deviceCode = `secure-${identifier()}${identifier()}`;
        const exchange = newExchange("pairing", content, {clientName: String(body.client_name ?? "")});
        state.exchanges.set(deviceCode, exchange);
        return send(200, {protocol: "downloadpulse.browser/1", device_code: deviceCode,
          enroll: {trust: TRUST_VERSION, transaction_id: content.transaction_id, from_device: exchange.acceptDevice,
            commitment: exchange.commitment}, expires_in: 600, interval: 2});
      }
      const userCode = `ABCD-${String(state.pairings.size + 1).padStart(4, "0")}`;
      const deviceCode = `device-${userCode}`;
      state.pairings.set(deviceCode, {userCode, status: "pending"});
      return send(200, {protocol: state.mode === "previous-name" ? "debridpulse.browser/1" : "downloadpulse.browser/1", device_code: deviceCode, user_code: userCode,
        verification_path: state.verificationPath ?? `/?connect-browser=${userCode}`, expires_in: 600, interval: 2});
    }
    if (url.pathname === "/api/browser/v1/pairings/key" && req.method === "POST") {
      const exchange = state.exchanges.get(String(body.device_code ?? ""));
      return send(200, exchangeKeys(exchange?.kind === "pairing" ? exchange : undefined, body.key));
    }
    if (url.pathname === "/api/browser/v1/pairings/confirm" && req.method === "POST") {
      const key = String(body.device_code ?? "");
      return send(200, state.exchanges.get(key)?.kind === "pairing" ? confirm(key, body.mac) : {status: "expired"});
    }
    if (url.pathname === "/api/browser/v1/pairings/cancel" && req.method === "POST") {
      const key = String(body.device_code ?? "");
      if (state.exchanges.get(key)?.kind === "pairing" && !state.exchanges.get(key).result) state.exchanges.delete(key);
      return send(200, {ok: true});
    }
    if (url.pathname === "/api/browser/v1/pairings/poll" && req.method === "POST") {
      // A secure pairing is answered only by its confirm: never here, never with a token in the clear.
      if (state.exchanges.has(String(body.device_code ?? ""))) return send(200, {status: "expired"});
      const pairing = state.pairings.get(body.device_code);
      if (!pairing) return send(200, {status: "expired"});
      if (pairing.status === "approved") {
        state.pairings.delete(body.device_code);
        return send(200, {status: "approved", token: "dp_fake-token", token_id: "tok-1", label: "Laptop-Chrome"});
      }
      if (pairing.status !== "pending") state.pairings.delete(body.device_code);
      return send(200, {status: pairing.status, interval: 2});
    }
    // The identity check (1.0.8): no credential; a DownloadPulse before 1.0.8 has no such route.
    if (url.pathname === "/api/browser/v1/identity" && req.method === "POST") {
      state.identityChecks.push(body);
      // ``holdIdentity``: a test holds this check open (a promise) to act while it is in flight.
      if (state.holdIdentity) await state.holdIdentity();
      if (!state.identity) return send(404, {detail: "Not Found"});
      if (body.token_id !== "tok-1") return send(404, {detail: "Connected browser not found.", code: "browser.identity.unknown"});
      // A secured connection (AC-01): answered by its trust key alone (identity v2), under the one origin.
      const held = state.trusts.get(TOKEN_ID);
      if (held) {
        // ``forgeIdentity``: at that epoch, a proof by a key that is not this connection's trust.
        const root = state.forgeIdentity !== null && state.forgeIdentity === held.epoch ? randomBytes(32) : held.root;
        return send(200, {protocol: "downloadpulse.browser/1", identity: 2, epoch: held.epoch,
          proof: trustIdentityProof(root, state.trustOrigin, TOKEN_ID, held.epoch, String(body.nonce ?? ""))});
      }
      return send(200, {protocol: "downloadpulse.browser/1", identity: 1,
        proof: identityProof(state.identityToken, String(body.nonce), String(body.origin))});
    }
    if (url.pathname === "/api/browser/v1/session" && req.method === "DELETE") {
      state.disconnects = (state.disconnects ?? 0) + 1;
      // ``removedThere``: this browser was already removed in DownloadPulse, which refuses its token.
      if (req.headers.authorization !== "Bearer dp_fake-token" || state.removedThere) return send(401, DP_UNAUTHORIZED);
      state.revoked = true;
      return send(200, {ok: true});
    }
    if (state.revoked && url.pathname.startsWith("/api/browser/v1/") && !url.pathname.startsWith("/api/browser/v1/pairings")) {
      return send(401, DP_UNAUTHORIZED);
    }
    // Securing an existing connection in place (its one-time upgrade), and the nonces sealed requests name.
    if (url.pathname.startsWith("/api/browser/v1/trust/") && req.method === "POST") {
      if (req.headers.authorization !== BEARER) return send(401, DP_UNAUTHORIZED);
      const key = `upgrade:${TOKEN_ID}`;
      const step = url.pathname.slice("/api/browser/v1/trust/".length);
      if (step === "start") {
        if (!state.secure) {
          return send(409, {detail: "Only DownloadPulse on this computer secures a browser's connection.",
            code: "browser.trust.unavailable", params: {}});
        }
        let content;
        try {
          content = startContent(body.enroll);
        } catch (error) {
          throw refused(error);
        }
        const exchange = newExchange("upgrade", content, {clientName: LABEL});
        state.exchanges.set(key, exchange);   // a new start supersedes the one before
        return send(200, {protocol: "downloadpulse.browser/1", trust: TRUST_VERSION, transaction_id: content.transaction_id,
          from_device: exchange.acceptDevice, commitment: exchange.commitment, expires_in: 600});
      }
      if (step === "key") return send(200, exchangeKeys(state.exchanges.get(key), body.key));
      if (step === "confirm") return send(200, confirm(key, body.mac));
      if (step === "cancel") {
        if (state.exchanges.has(key) && !state.exchanges.get(key).result) state.exchanges.delete(key);
        return send(200, {ok: true});
      }
      if (step === "nonce") {
        const secured = securedFor(req);
        if (!secured) return send(409, {detail: "This connection is not secured.", code: "browser.trust.not_secured", params: {}});
        return send(200, {nonce: state.nonces.issue(secured.tokenId, secured.epoch), expires_in: NONCE_SECONDS});
      }
    }
    if (url.pathname === "/api/browser/v1/application/show" && req.method === "POST") {
      // The installed desktop application brings its window forward; a server has none.
      if (state.mode === "too-old") return send(404, {detail: "Not Found"});
      if (state.desktop) state.shows += 1;
      return send(200, {desktop: state.desktop});
    }
    if (url.pathname === "/api/browser/v1/session") {
      state.sessionAuth.push({authorization: req.headers.authorization, cookie: req.headers.cookie ?? null});
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      return send(200, {protocol: state.mode === "wrong-protocol" ? "downloadpulse.browser/0"
        : state.mode === "previous-name" ? "debridpulse.browser/1" : "downloadpulse.browser/1",
        token: {id: "tok-1", label: "Laptop-Chrome"},
        account: {display_name: "Una", ...(state.correspondence ? {correspondence: state.correspondence} : {})},
        ...(state.appearance ? {appearance: state.appearance} : {}),
        // A DownloadPulse that takes the links' cookies says so (``videoCookies``; an older one says
        // nothing); 1.0.2 also takes the page they came from (``referrer``).
        ...(state.videoCookies || state.referrer || state.identity || state.submissionIntent || state.input
          || state.queueOrder || state.resourceNaming || state.secure || state.correspondence ? {capabilities: {
          ...(state.resourceNaming ? {resource_naming: 1} : {}),
          ...(state.correspondence ? {account_correspondence: 1} : {}),
          ...(state.identity ? {identity: 1} : {}),
          // DownloadPulse on this computer secures this connection (AC-01); whether it holds its trust now.
          ...(state.secure ? {trust: TRUST_VERSION, secured: state.trusts.has(TOKEN_ID)} : {}),
          ...(state.input ? {input: 1} : {}),
          ...(state.queueOrder ? {queue_order: 1} : {}),
          ...(state.telemetry ? {telemetry: 1} : {}),
          ...(state.submissionIntent ? {submission_intent: 1} : {}),
          ...(state.videoCookies ? {cookies: {max_count: 300, max_bytes: 32768, sources: ["links"]}} : {}),
          ...(state.referrer ? {referrer: {max_length: 2048, sources: ["links"]}} : {})}} : {})});
    }
    // What the links would ask, as DownloadPulse's Media Downloads says it: a YouTube watch link
    // with ``list`` names one video in its playlist; ``/playlist?list=`` names the playlist itself.
    if (url.pathname === "/api/browser/v1/links/intent" && req.method === "POST") {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      if (!state.submissionIntent) return send(404, {detail: "Not Found"});
      // A secured connection's links arrive sealed and its answer is authenticated to that very request (LI-A).
      const secured = securedFor(req);
      if (secured) body = opened(secured, "links.intent");
      const answered = (value) => send(200, secured ? authenticated(secured, "links.intent-answer", value) : value);
      const links = Array.isArray(body.links) ? body.links : [];
      state.intents.push(links);
      if (state.intentFails === "error") return send(500, {detail: "Internal Server Error"});
      if (state.intentFails === "lost") {
        throw new Refusal(409, "DownloadPulse no longer holds this browser's secure connection. Secure it again in the extension.",
          "browser.trust.lost");
      }
      if (state.intentFails === "busy") {
        throw new Refusal(503, "DownloadPulse can't check this browser's secure connection right now. Try again shortly.",
          "browser.trust.busy");
      }
      if (state.intentFails === "malformed") return answered({links: "?"});
      // ``nested``: well-formed at the top, but asking a link that was never sent.
      if (state.intentFails === "nested") return answered({members: links.length, collections: [],
        links: [{index: links.length + 5, choices: [{scope: "item", label: "Current Video"}, {scope: "collection", label: "Playlist"}]}]});
      const asks = links.flatMap((link, index) => /[?&]v=/.test(link) && /[?&]list=/.test(link)
        ? [{index, choices: [{scope: "item", label: "Current Video"}, {scope: "collection", label: "Playlist"}]}] : []);
      return answered({members: links.length, links: asks, groupings: ["grouped", "individual"],
        collections: links.flatMap((link, index) => (/\/playlist\?list=/.test(link) ? [index] : []))});
    }
    if (url.pathname === "/api/browser/v1/jobs" && req.method === "POST") {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      // From a secured connection the WHOLE submission arrives sealed; its receipt is authenticated.
      const secured = securedFor(req);
      if (secured) body = opened(secured, "jobs.submit");
      const receipt = (status, view) => send(status, secured ? authenticated(secured, "jobs.submit-receipt", view) : view);
      if (state.refuse) return send(422, {detail: {code: state.refuse, message: "refused", retryable: false}});
      // ``resource_addresses`` as core takes it (external/service.py): a DownloadPulse that does not
      // say it takes it (1.0.16) refuses it as an unknown field; one that does refuses the WHOLE job
      // for an address over 8192 characters. Either way nothing is admitted.
      if (body.resource_addresses !== undefined && (!state.resourceNaming
          || Object.values(body.resource_addresses).some((address) => String(address).length > 8192))) {
        state.refusedNaming += 1;
        state.refusedKeys.push(body.idempotency_key);
        return send(422, {detail: {code: "invalid_request", message: "resource_addresses", retryable: false}});
      }
      state.submits += 1;
      // DebridPulse's idempotency: the same key answers the same job (200), never a second one.
      const known = state.keys.get(body.idempotency_key);
      if (known) return receipt(200, state.views.get(known));
      state.jobs.push({body, cookie: req.headers.cookie ?? null});
      const id = `job_${state.jobs.length}`;
      state.keys.set(body.idempotency_key, id);
      // ``dropNext``: the job is made, but no answer comes before the extension's 8 s timeout
      // (a connection reset alone is retried by the browser itself, so it would prove nothing).
      if (state.dropNext) {
        state.dropNext = false;
        touch({id, submitted_at: new Date().toISOString(), display_name: body.display_name ?? "", name: "placeholder",
          source: {kind: body.source?.kind}, phase: "accepted", reason: "awaiting_resolution", actionability: "wait",
          paused_by: null, progress: null, estimate: null});
        return setTimeout(() => req.socket.destroy(), 9500);
      }
      // ``unlisted``: the job is made, but never appears in this browser's listing.
      if (state.unlisted) state.hidden.add(id);
      touch({id, submitted_at: new Date().toISOString(), display_name: body.display_name ?? "",
        name: body.display_name || "placeholder",
        source: {kind: body.source?.kind}, phase: "accepted", reason: "awaiting_resolution", actionability: "wait",
        paused_by: null, progress: null, estimate: null});
      // ``settleAs``: the job settles at once, before the answer (a fast failure), as DownloadPulse may.
      if (state.settleAs) touch({...state.views.get(id), ...state.settleAs});
      return receipt(201, {...state.views.get(id), phase: "accepted", reason: "awaiting_resolution"});
    }
    if (url.pathname === "/api/browser/v1/jobs" && req.method === "GET") {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      const after = Number(url.searchParams.get("after") ?? 0);
      state.listPolls.push(Date.now());
      await held("jobs");
      const jobs = [...state.views.values()].filter((view) => view.cursor > after && !state.hidden.has(view.id))
        .sort((a, b) => a.cursor - b.cursor);
      const answer = {jobs, next_cursor: jobs.length ? jobs.at(-1).cursor : after, more: false};
      // ``listDelay``: the listing is read now and answered later (a slow server, a slow link).
      if (state.listDelay) return setTimeout(() => send(200, answer), state.listDelay);
      return send(200, answer);
    }
    if (url.pathname === "/api/browser/v1/telemetry" && req.method === "GET" && state.telemetry) {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      state.telemetryReads.push(Date.now());
      if (state.telemetryFail) return send(500, {detail: "Internal Server Error"});
      const jobs = [...state.views.values()].filter((view) => view.reason === "downloading" && state.live.has(view.id))
        .map((view) => ({id: view.id, ...state.live.get(view.id)}));
      if (state.telemetryDelay) return setTimeout(() => send(200, {jobs}), state.telemetryDelay);
      return send(200, {jobs});
    }
    const choice = /^\/api\/browser\/v1\/jobs\/([^/]+)\/selection$/.exec(url.pathname);
    if (choice) {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      const id = decodeURIComponent(choice[1]);
      const view = state.views.get(id);
      if (!view) return send(404, {detail: {code: "job_not_found"}});
      const waiting = state.selections.get(id);
      if (req.method === "GET") return send(200, waiting ? {awaiting: true, ...waiting} : {awaiting: false});
      if (req.method !== "POST") return send(405, {detail: "Method Not Allowed"});
      if (state.chooseRefuse) return send(409, {detail: {code: state.chooseRefuse, message: "refused", retryable: true}});
      if (!waiting) return send(409, {detail: {code: "selection_not_pending", message: "decided", retryable: false}});
      const offered = new Set(waiting.entries.map((entry) => entry.entry_id));
      if (Object.keys(body).some((key) => !["manifest_id", "entry_ids"].includes(key)) || body.manifest_id !== waiting.manifest_id
          || !Array.isArray(body.entry_ids) || !body.entry_ids.length || !body.entry_ids.every((entry) => offered.has(entry))) {
        return send(422, {detail: {code: "invalid_request", message: "invalid", retryable: false}});
      }
      state.chosen.push({job: id, ...body});
      state.selections.delete(id);
      touch({...view, phase: "processing", reason: "downloading", actionability: "wait"});
      return send(200, {...state.views.get(id), chosen: body.entry_ids.length});
    }
    const asked = /^\/api\/browser\/v1\/jobs\/([^/]+)\/input$/.exec(url.pathname);
    if (asked) {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      if (!state.input) return send(404, {detail: "Not Found"});
      // To a secured connection the question is authenticated, and the answer arrives sealed to it (P4).
      const secured = securedFor(req);
      const id = decodeURIComponent(asked[1]);
      const view = state.views.get(id);
      if (!view) return send(404, {detail: {code: "job_not_found"}});
      const held = state.challenges.get(id);
      // ``inputFail``: its sign-in cannot be read just now (a 500): nothing is concluded from that.
      if (req.method === "GET" && state.inputFail) return send(500, {detail: "Internal Server Error"});
      if (req.method === "GET") {
        const question = !held ? {awaiting: false} : held.decidable === false ? {awaiting: true, decidable: false}
          : {awaiting: true, decidable: true, challenge: {...held.challenge, binding: bindingOf(held.challenge)}};
        return send(200, secured ? authenticated(secured, "input-challenge", question) : question);
      }
      if (req.method !== "POST") return send(405, {detail: "Method Not Allowed"});
      if (secured) {
        // Sealed to the question as the extension was shown it: its ID and generation are bound into the
        // envelope (its ``resource``), so it opens for no other question, job or connection.
        const sealed = body.sealed && typeof body.sealed === "object" && !Array.isArray(body.sealed) ? body.sealed : {};
        const resource = typeof sealed.resource === "string" ? sealed.resource : "";
        if (Object.keys(body).join() === "sealed") {
          const {resource: _resource, ...envelope} = sealed;
          body = {sealed: envelope};
        }
        body = opened(secured, "jobs.input", resource);
        if (`${body.challenge_id}|${body.generation}` !== resource) throw refused(new TrustRefused());
      }
      if (state.inputRefuse) return send(409, {detail: {code: state.inputRefuse, message: "refused", retryable: false}});
      if (!held) return send(409, {detail: {code: "input_not_pending", message: "answered", retryable: false}});
      if (body.challenge_id !== held.challenge.id || body.generation !== held.challenge.generation) {
        return send(409, {detail: {code: "input_stale", message: "stale", retryable: false}});
      }
      const method = held.challenge.methods.find((item) => item.method === body.method);
      const allowed = new Set(["challenge_id", "generation", "method", "binding",
        ...(method?.fields ?? []).map((field) => field.name)]);
      if (!method || Object.keys(body).some((key) => !allowed.has(key)) || typeof body.binding !== "string") {
        return send(422, {detail: {code: "invalid_request", message: "invalid", retryable: false}});
      }
      // Answered for another presentation of the question (another recipient, methods or identity): stale.
      if (body.binding !== bindingOf(held.challenge)) {
        return send(409, {detail: {code: "input_stale", message: "stale", retryable: false}});
      }
      const {binding: _binding, ...answered} = body;
      state.answers.push({job: id, ...answered});
      if (state.inputVerdict === "reject") {
        // Refused by the server it signs in to: asked again, the next generation of the same question.
        setTimeout(() => {
          const now = state.challenges.get(id);
          if (now) state.challenges.set(id, {...now, challenge: {...now.challenge, generation: now.challenge.generation + 1}});
        }, 300);
      } else {
        setTimeout(() => {
          state.challenges.delete(id);
          touch({...state.views.get(id), phase: "processing", reason: "downloading", actionability: "wait"});
        }, 300);
      }
      return secured ? send(200, authenticated(secured, "input-verdict", {accepted: true})) : send(202, {accepted: true});
    }
    if (url.pathname === "/api/browser/v1/queue") {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      if (!state.queueOrder) return send(404, {detail: "Not Found"});
      if (req.method === "GET") {
        state.queueReads += 1;
        await held("queue");
        return state.queueFail ? send(500, {detail: "Internal Server Error"}) : send(200, {jobs: state.queue});
      }
      if (req.method !== "POST") return send(405, {detail: "Method Not Allowed"});
      state.moves.push(body);
      const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => item === b[i]);
      // ``queueStale``: the order moved since the extension read it (once).
      if (state.queueStale) {
        state.queueStale = false;
        return send(409, {detail: {code: "queue_changed", message: "changed", retryable: true}});
      }
      if (!same(body.expected, state.queue)) return send(409, {detail: {code: "queue_changed", message: "changed", retryable: true}});
      if (!same([...body.order].sort(), [...state.queue].sort())) {
        return send(422, {detail: {code: "invalid_request", message: "invalid", retryable: false}});
      }
      state.queue = body.order.slice();
      return send(200, {jobs: state.queue});
    }
    const control = /^\/api\/browser\/v1\/jobs\/([^/]+)\/(controls|withdraw)$/.exec(url.pathname);
    if (control && req.method === "POST") {
      const view = state.views.get(decodeURIComponent(control[1]));
      if (!view) return send(404, {detail: {code: "job_not_found"}});
      if (control[2] === "withdraw") {
        state.selections.delete(view.id);
        state.challenges.delete(view.id);
        touch({...view, phase: "withdrawn", reason: "withdrawn_by_client", actionability: "none"});
        return send(200, {ok: true});
      }
      state.controls.push(body);
      if (state.declineControl) return send(200, {disposition: "declined", reason: state.declineControl});
      touch(body.kind === "pause" ? {...view, reason: "paused", paused_by: "client"}
        : {...view, reason: "downloading", paused_by: null});
      return send(200, {disposition: "honored", reason: body.kind === "pause" ? "paused" : "resumed"});
    }
    return send(404, {detail: "Not Found"});
  };
  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      // DownloadPulse's refusal as its DisplayError says it; the same one for every trust failure.
      state.trustRefusals.push({path: new URL(req.url, "http://fake").pathname, status: error.status, code: error.code});
      res.writeHead(error.status, {"Content-Type": "application/json"});
      res.end(JSON.stringify({detail: error.message, code: error.code, params: {}}));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    state, port: server.address().port,
    setJob(id, fields) {
      return touch({...state.views.get(id), ...fields});
    },
    /** A job now waits for its playlist's videos to be chosen (B3-3), as DownloadPulse says it. */
    awaitChoice(id, selection) {
      state.selections.set(id, {decidable: true, selected_entry_ids: [], source_truncated: false, source_total: null, ...selection});
      return touch({...state.views.get(id), phase: "processing", reason: "selection_required", actionability: "operator"});
    },
    /** A job now waits for a sign-in (1.0.16, WS2.1), as DownloadPulse's INPUT_REQUIRED says it. */
    awaitSignIn(id, challenge, {decidable = true} = {}) {
      state.challenges.set(id, {decidable, challenge: {id: "ch-1", generation: 1, subject: `subject-${id}`,
        reason: "auth_required", origin: "provider", authority: "files.example.com", recipient: "https://files.example.com",
        methods: [{method: "username_password", fields: [{name: "username", required: true}, {name: "password", required: true}]}],
        facts: [], ...challenge}});
      return touch({...state.views.get(id), phase: "processing", reason: "input_required", actionability: "operator"});
    },
    /** Its answers to ``name`` ("jobs", "queue") wait from now on; the returned call lets them all go. */
    hold(name) {
      let release;
      state.held[name] = new Promise((done) => { release = done; });
      return () => { state.held[name] = null; release(); };
    },
    setLive(id, figures) {
      state.live.set(id, figures);
    },
    answer(status) {
      for (const pairing of state.pairings.values()) if (pairing.status === "pending") pairing.status = status;
    },
    /**
     * What DownloadPulse's own window asks its person about (browser_pairing.window_pending): each secure
     * pairing or upgrade once its numbers exist. Never a key or a token.
     */
    windowPending() {
      return [...state.exchanges.values()].filter((item) => item.status === "pending" && item.sas && !item.failed)
        .map((item) => ({ref: item.ref, kind: item.kind, client_name: item.clientName, numbers: [...item.sas]}));
    },
    /** The window's Approve or Deny (browser_pairing.window_answer): only once its numbers exist. */
    windowAnswer(ref, approve) {
      const exchange = [...state.exchanges.values()].find((item) => item.ref === ref);
      if (!exchange || exchange.status !== "pending" || !exchange.sas || exchange.failed) {
        throw new Error("This connection request has expired or was already answered.");
      }
      exchange.status = approve ? "approved" : "denied";
    },
    /** The trust this connection holds here (kept on its token's row: a restarted DownloadPulse still holds it). */
    heldTrust() {
      const held = state.trusts.get(TOKEN_ID);
      return held ? {tokenId: TOKEN_ID, ...held} : null;
    },
    // Every open connection too (a ``hang``ing one, a browser's kept-alive one): closed means unreachable.
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
