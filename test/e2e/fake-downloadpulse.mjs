// SPDX-License-Identifier: GPL-2.0-or-later
// A fake DownloadPulse speaking the browser pairing contract (DebridPulse
// BROWSER_CLIENT.md §1-2), for the onboarding tests. A test sets ``mode``
// and answers the pending pairing as a person would on the server.
import http from "node:http";
import {createHash, createHmac} from "node:crypto";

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
export async function fakeDownloadPulse({port = 0, mode = "current", identity = true, identityToken = "dp_fake-token",
  verificationPath = null} = {}) {
  const state = {mode, pairings: new Map(), lastClientName: "", sessionAuth: [], jobs: [], refuse: null,
    views: new Map(), seq: 0, listPolls: [], controls: [], declineControl: null,
    desktop: false, shows: 0, down: false, keys: new Map(), dropNext: false, submits: 0, videoCookies: true, referrer: true,
    settleAs: null, hang: false, removedThere: false, proxy401: false, proxied: 0, failPolls: 0, unlisted: false, hidden: new Set(),
    appearance: {mode: "dark", dark_palette: "debridpulse-dark", light_palette: "debridpulse-light"},
    identity, identityToken, verificationPath, identityChecks: [], requests: [],
    // ``submissionIntent``: a DownloadPulse that asks what links need before they are sent
    // (capabilities.submission_intent, POST /api/browser/v1/links/intent); off, an older one.
    submissionIntent: false, intents: [],
    // ``intentFails``: it says it asks, then answers the question with "error" (500), "malformed" (200, no
    // answer) or "nested" (200, asking a position that was never sent).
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
    queueOrder: false, queue: [], moves: []};
  // A job's public view (DebridPulse BROWSER_CLIENT.md §2a), moved by ``setJob``.
  const touch = (view) => { view.cursor = ++state.seq; state.views.set(view.id, view); return view; };
  // DownloadPulse's ``binding`` of a question (input_required.challenge_binding): everything a decision is
  // about -- id, generation, recipient, reason, methods, server identity. Here a readable stand-in.
  const bindingOf = (challenge) => JSON.stringify([challenge.id, challenge.generation, challenge.recipient ?? "",
    challenge.reason, challenge.methods.map((item) => item.method),
    challenge.facts.find((fact) => fact.name === "server_identity_fingerprint")?.value ?? ""]);
  const server = http.createServer(async (req, res) => {
    const body = await new Promise((resolve) => {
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
    state.requests.push({method: req.method, path: url.pathname, authorization: req.headers.authorization ?? null,
      cookies: Array.isArray(body.cookies) ? body.cookies.length : 0});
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
      const userCode = `ABCD-${String(state.pairings.size + 1).padStart(4, "0")}`;
      const deviceCode = `device-${userCode}`;
      state.pairings.set(deviceCode, {userCode, status: "pending"});
      return send(200, {protocol: state.mode === "previous-name" ? "debridpulse.browser/1" : "downloadpulse.browser/1", device_code: deviceCode, user_code: userCode,
        verification_path: state.verificationPath ?? `/?connect-browser=${userCode}`, expires_in: 600, interval: 2});
    }
    if (url.pathname === "/api/browser/v1/pairings/poll" && req.method === "POST") {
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
        token: {id: "tok-1", label: "Laptop-Chrome"}, account: {display_name: "Una"},
        ...(state.appearance ? {appearance: state.appearance} : {}),
        // A DownloadPulse that takes the links' cookies says so (``videoCookies``; an older one says
        // nothing); 1.0.2 also takes the page they came from (``referrer``).
        ...(state.videoCookies || state.referrer || state.identity || state.submissionIntent || state.input
          || state.queueOrder ? {capabilities: {
          ...(state.identity ? {identity: 1} : {}),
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
      const links = Array.isArray(body.links) ? body.links : [];
      state.intents.push(links);
      if (state.intentFails === "error") return send(500, {detail: "Internal Server Error"});
      if (state.intentFails === "malformed") return send(200, {links: "?"});
      // ``nested``: well-formed at the top, but asking a link that was never sent.
      if (state.intentFails === "nested") return send(200, {members: links.length, collections: [],
        links: [{index: links.length + 5, choices: [{scope: "item", label: "Current Video"}, {scope: "collection", label: "Playlist"}]}]});
      const asks = links.flatMap((link, index) => /[?&]v=/.test(link) && /[?&]list=/.test(link)
        ? [{index, choices: [{scope: "item", label: "Current Video"}, {scope: "collection", label: "Playlist"}]}] : []);
      return send(200, {members: links.length, links: asks, groupings: ["grouped", "individual"],
        collections: links.flatMap((link, index) => (/\/playlist\?list=/.test(link) ? [index] : []))});
    }
    if (url.pathname === "/api/browser/v1/jobs" && req.method === "POST") {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      if (state.refuse) return send(422, {detail: {code: state.refuse, message: "refused", retryable: false}});
      state.submits += 1;
      // DebridPulse's idempotency: the same key answers the same job (200), never a second one.
      const known = state.keys.get(body.idempotency_key);
      if (known) return send(200, state.views.get(known));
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
      return send(201, {...state.views.get(id), phase: "accepted", reason: "awaiting_resolution"});
    }
    if (url.pathname === "/api/browser/v1/jobs" && req.method === "GET") {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      const after = Number(url.searchParams.get("after") ?? 0);
      state.listPolls.push(Date.now());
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
      const id = decodeURIComponent(asked[1]);
      const view = state.views.get(id);
      if (!view) return send(404, {detail: {code: "job_not_found"}});
      const held = state.challenges.get(id);
      // ``inputFail``: its sign-in cannot be read just now (a 500): nothing is concluded from that.
      if (req.method === "GET" && state.inputFail) return send(500, {detail: "Internal Server Error"});
      if (req.method === "GET") {
        if (!held) return send(200, {awaiting: false});
        return send(200, held.decidable === false ? {awaiting: true, decidable: false}
          : {awaiting: true, decidable: true, challenge: {...held.challenge, binding: bindingOf(held.challenge)}});
      }
      if (req.method !== "POST") return send(405, {detail: "Method Not Allowed"});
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
      return send(202, {accepted: true});
    }
    if (url.pathname === "/api/browser/v1/queue") {
      if (req.headers.authorization !== "Bearer dp_fake-token") return send(401, DP_UNAUTHORIZED);
      if (!state.queueOrder) return send(404, {detail: "Not Found"});
      if (req.method === "GET") return send(200, {jobs: state.queue});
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
    setLive(id, figures) {
      state.live.set(id, figures);
    },
    answer(status) {
      for (const pairing of state.pairings.values()) if (pairing.status === "pending") pairing.status = status;
    },
    // Every open connection too (a ``hang``ing one, a browser's kept-alive one): closed means unreachable.
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
