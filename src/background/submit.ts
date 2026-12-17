// SPDX-License-Identifier: GPL-2.0-or-later
// Sending downloads (WS-E2): one gesture is one submission under one
// idempotency key (B7), reused for a repeat of the same send within 10 minutes
// (operator, 2026-11-19), so DownloadPulse never queues it twice. A .torrent/.nzb/.meta4 link is captured first, with
// the person's own login for that site (spike S1, B5): the file URL itself
// is never sent, stored or logged. Feedback goes to the frame the gesture
// came from, else to the toolbar badge (B6).

import {appearanceFor, serverAppearances} from "../shared/appearance";
import {capabilities, defaultServer, forgetConnectionRefused, forgetCapabilities, servers, token, whileConnectedWith} from "../shared/connection";
import {message} from "../shared/i18n";
import {capturedName, isIndexerRefusal} from "../shared/capture";
import {captureKind, extractUrls, type CaptureKind} from "../shared/classify";
import {controlJob, isLocal, isPrivateHost, linksIntent, resolvesPrivate, resourceAddress, ServerError, signInMayTravel, submitJob, type Cookie, type LinksIntent, type Source} from "../shared/server";
import {unmarkCleared} from "../shared/cleared";
import {settings} from "../shared/settings";
import {cookiesFor} from "./cookies";
import {cachedJobs, wake} from "./monitor";
import {forgetDigest, keyAnswered, keyFor} from "./sent-keys";
import {askIntent, asks} from "./intent";

/**
 * DownloadPulse's own limits, exactly (1.0.8, WS-A11): a .torrent and a Metalink 16 MB decimal
 * (MAX_TORRENT_BYTES, MAX_METALINK_BYTES), an NZB 8 MiB (MAX_NZB_BYTES). A file past them is
 * refused here, before it is sent, as DownloadPulse would refuse it.
 */
const LIMITS: Record<CaptureKind, number> = {torrent: 16_000_000, nzb: 8 * 1024 * 1024, metalink: 16_000_000};
const CAPTURE_TIMEOUT_MS = 30_000;
/** At most this many plain links go in one selection's batch; the person is told when more were found. */
export const BATCH_LIMIT = 100;
/**
 * At most this many magnets and captured files from one selection (1.0.8, WS-A3), the batch's own
 * limit: each is a job of its own and a captured one is fetched with the person's sign-in, so a
 * page's hidden text can't turn one press into thousands of either. The person is told, as for links.
 */
export const SINGLE_LIMIT = 100;

/** How many of ``wanted`` separate jobs a page's send may still make (background/page-sends.ts); none given, all. */
export type Allowance = (wanted: number) => number;

export interface Origin {
  tabId?: number;
  frameId?: number;
}

class Refused extends Error {
  constructor(public readonly key: string) {
    super(key);
  }
}

// Server refusal codes (DebridPulse ExternalRefused) → what the person is told.
const REFUSALS: Record<string, string> = {
  local_network_confirmation_required: "sendLocalNetwork", acquisition_scope_required: "sendCollectionItem",
  client_job_limit: "sendTooMany", source_too_large: "sendTooLarge", invalid_source: "sendInvalid",
  unsupported_source: "sendInvalid", source_kind_not_permitted: "sendInvalid", source_refused: "sendRefused",
  source_unavailable: "sendUnavailable", unauthorized: "sendNotConnected",
  // AC-01: a secured connection that could not prove itself now -- nothing was sent.
  not_secured: "sendNotSecured",
};

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(text);
}

/** B5: fetch the file as the browser would, with the person's cookies for that site. */
async function capture(href: string, kind: CaptureKind): Promise<Source> {
  const url = new URL(href);
  // The capture transport rule, decided before any request (operator, 2026-11-18; store review):
  // HTTPS, or plain HTTP only on this computer or the private network; never across the
  // internet, where the link (which may carry a key) and the person's sign-in would cross unencrypted.
  if (url.protocol !== "https:" && !isLocal(url.origin) && !isPrivateHost(url.hostname)
      && !(await resolvesPrivate(url.hostname))) throw new Refused("sendCaptureInsecure");
  if (!(await chrome.permissions.contains({origins: [`${url.origin}/*`]}))) throw new Refused("sendNoSiteAccess");
  let response: Response;
  try {
    // No redirect is followed: a browser does not show where one leads before following it, so a
    // redirect could carry the request (and the sign-in) to plain HTTP. One is refused instead.
    response = await fetch(url, {credentials: "include", redirect: "manual", cache: "no-store",
      signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS)});
  } catch {
    throw new Refused("sendCaptureFailed");
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) throw new Refused("sendCaptureRedirect");
  if (!response.ok) throw new Refused("sendCaptureFailed");
  if (/^\s*(text\/html|application\/xhtml)/i.test(response.headers.get("Content-Type") ?? "")) {
    throw new Refused("sendCaptureWebPage");
  }
  const declared = Number(response.headers.get("Content-Length") ?? "0");
  if (declared > LIMITS[kind]) throw new Refused("sendTooLarge");
  const bytes = await bounded(response, LIMITS[kind]);
  if (!bytes.length) throw new Refused("sendCaptureFailed");
  // A newznab indexer answers a refusal with an <error> document and 200: that
  // is not the file. Anything else goes to DownloadPulse, which validates it.
  const head = new TextDecoder().decode(bytes.subarray(0, 65536));
  if (kind === "nzb" && isIndexerRefusal(head)) throw new Refused("sendCaptureFailed");
  const filename = capturedName(response.headers.get("Content-Disposition") ?? "", url.pathname, kind, head);
  const encoded = base64(bytes);
  return kind === "torrent" ? {kind, filename, torrent_base64: encoded}
    : kind === "nzb" ? {kind, filename, nzb_base64: encoded} : {kind, filename, metalink_base64: encoded};
}

/**
 * The body, read as it arrives and stopped past ``limit`` (review, 2026-11-19): a file with
 * no Content-Length is never buffered whole first, and a timeout mid-read is a capture failure.
 */
async function bounded(response: Response, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        void reader.cancel();
        throw new Refused("sendTooLarge");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused("sendCaptureFailed");
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

/** B6 (WS-E3): what the download is called in the list. */
function displayName(source: Source): string {
  if (source.kind === "magnet") {
    try {
      return new URL(source.magnet).searchParams.get("dn") ?? "";
    } catch {
      return "";
    }
  }
  if (source.kind === "links") {
    if (source.links.length !== 1) return "";
    try {
      // Only a real file name (it has an extension): a page's path (YouTube's
      // "watch") is no name, and DownloadPulse's own title is shown instead.
      const last = decodeURIComponent(new URL(source.links[0]!).pathname.split("/").pop() ?? "");
      return /\.[A-Za-z0-9]{1,8}$/.test(last) ? last : "";
    } catch {
      return "";
    }
  }
  return source.filename;
}

/** Where a send went: the connection it used (its server and token) and DownloadPulse's job. */
export interface Sent { server: string; browserToken: string; job: string }

/**
 * Where a send goes (WS-X1): the server it names, else the default. ``null``: it named one that
 * is not (or no longer) saved, which is refused -- a send never falls back to another server.
 */
async function target(server: string | null | undefined): Promise<string | null> {
  return server === undefined ? defaultServer() : server;
}

async function send(source: Source, server: string, cookies: Cookie[] = [], referrer = ""): Promise<Sent> {
  const browserToken = await token(server);
  const connected = browserToken ? {server} : null;
  if (!connected || !browserToken) throw new Refused("sendNotConnected");
  let {digest, key, job} = await keyFor(connected.server, source, cookies);
  // Sent again while its download is paused (operator, 2026-11-22): the person wants it now, and
  // may resume it whoever paused it. Only everything paused at once is left alone; then (or if
  // the resume is not honored) the send goes as a new request, joined to the one download.
  const known = job ? (await cachedJobs(connected.server))[job] : undefined;
  if (known && known.reason === "paused") {
    if (known.paused_by !== "administrator") {
      try {
        const decision = await controlJob(connected.server, browserToken, known.id, "resume");
        if (decision.disposition === "honored") {
          await reshow(connected.server, browserToken, known.id);
          wake();
          return {server: connected.server, browserToken, job: known.id};
        }
      } catch {
        // not answered: sent as a new request below
      }
    }
    await forgetDigest(digest);
    ({digest, key} = await keyFor(connected.server, source, cookies));
  } else if (known) {
    await reshow(connected.server, browserToken, known.id);
  }
  const name = displayName(source);
  // A request that timed out or lost its connection may still have arrived: it is retried
  // once with the same key, so DownloadPulse answers the same job (review, 2026-11-19).
  const attempt = async (): Promise<Awaited<ReturnType<typeof submitJob>>> => {
    try {
      return await submitJob(connected.server, browserToken, key, source, name, cookies, referrer);
    } catch (error) {
      if (error instanceof ServerError && (error.failure === "unreachable" || error.failure === "certificate")) {
        return {ok: false, code: "unreachable", retryable: true};
      }
      // Something in front of DownloadPulse answered instead of it (review, 2026-11-19).
      if (error instanceof ServerError && error.failure === "blocked") throw new Refused("sendBlocked");
      throw error;
    }
  };
  let answer = await attempt();
  if (!answer.ok && answer.retryable) {
    // The same gesture, the same key: never a second download (B7).
    await new Promise((resolve) => setTimeout(resolve, 2000));
    answer = await attempt();
  }
  // Refused with where its link's resource was asked for (AUDIT-1.0.17 R2-D2): a DownloadPulse rolled
  // back to one that does not take it refuses the whole submission (an unknown field), definitively --
  // nothing was admitted. What it takes is read again now; if it no longer takes it, the same send goes
  // once more without it, under the same key (the naming context is no part of the send's identity).
  if (!answer.ok && answer.code === "invalid_request" && source.kind === "links" && source.resource_addresses) {
    await forgetCapabilities(connected.server, browserToken);
    // Sent again only to a DownloadPulse now read as not taking it, and taking all else that goes.
    let again = false;
    try {
      const now = await capabilities(connected.server, browserToken);
      again = !now.resourceNaming && (!cookies.length || now.videoCookies) && (!referrer || now.referrer);
    } catch {
      // not read: nothing more is sent
    }
    if (again) {
      const {resource_addresses: _naming, ...alone} = source;
      source = alone;
      answer = await attempt();
    }
  }
  // The job this send's key answered (after any resend above, which keeps the key): forgotten once
  // that job settles or is removed, so sending it again is a new request.
  if (answer.ok && answer.id) await keyAnswered(digest, answer.id);
  if (!answer.ok && answer.code === "unauthorized") await forgetConnectionRefused(connected.server, browserToken);
  // Refused with a sign-in or page: this DownloadPulse may no longer take them (a downgrade), so
  // what it takes is read again with the next send rather than kept until the popup opens.
  if (!answer.ok && answer.code !== "unauthorized" && answer.code !== "unreachable" && (cookies.length || referrer)) {
    await forgetCapabilities(connected.server, browserToken);
  }
  if (!answer.ok) throw new Refused(REFUSALS[answer.code] ?? "sendFailed");
  wake();
  return {server: connected.server, browserToken, job: answer.id ?? ""};
}

/** Whether a send asked the person (its window took the popup's place: the answer goes to the badge too). */
export interface AskContext { asked?: boolean }

/**
 * Links, as one links job or, when the person chooses, one job each (Tyler second pass, WS3).
 * A DownloadPulse that asks first (capabilities.submission_intent) says what sending them would
 * need; anything it needs is asked once, in DownloadPulse's own window (background/intent.ts),
 * before anything is sent. One ordinary link asks nothing and goes at once; so do links to a
 * DownloadPulse that does not ask, exactly as before. Cancelled: nothing is sent. Individual
 * transfers for a playlist: the playlist's own job carries them, and each video chosen from it
 * then becomes a job of its own (DownloadPulse's hand-off), listed and controlled as any other.
 */
async function sendLinks(links: string[], server: string, cookies: Cookie[] = [], referrer = "",
                         context: AskContext = {}): Promise<string | void> {
  const browserToken = await token(server);
  if (!browserToken) throw new Refused("sendNotConnected");
  // Only a DownloadPulse that does not say it asks is sent links as before. One that says it asks
  // and then gives no answer is never taken to ask nothing (B01): what it would have asked is
  // unknown, so nothing is sent and the person is told it was not.
  let intent: LinksIntent | null = null;
  if ((await capabilities(server, browserToken)).submissionIntent) {
    try {
      intent = await linksIntent(server, browserToken, links);
    } catch (error) {
      if (error instanceof ServerError) {
        // Said as a send would say it: something in front of DownloadPulse answered, its secured
        // connection needs securing again, or not sent.
        throw new Refused(error.failure === "blocked" ? "sendBlocked" : error.failure === "not_secured" ? REFUSALS.not_secured : "sendFailed");
      }
      throw error;
    }
  }
  if (!asks(intent)) {
    await send({kind: "links", links}, server, cookies, referrer);
    return;
  }
  // With two or more servers, the one it goes to, by its short name (never its address).
  const saved = await servers();
  const name = saved.length > 1 ? saved.find((item) => item.server === server)?.name : undefined;
  context.asked = true;
  const answer = await askIntent({links, intent, appearance: await appearanceFor(server),
    ...(name ? {to: name, toLook: (await serverAppearances())[server] ?? null} : {})});
  if (!answer) throw new Refused("sendCancelled");
  // A link that acquires a playlist (it is one, or its playlist was chosen) carries Individual
  // transfers in its own job: the videos chosen from it next each become a download of their own.
  const playlist = (link: string, index: number): boolean =>
    intent!.collections.includes(index) || answer.scopes[link] === "collection";
  const job = (link: string, index: number): Source => ({kind: "links", links: [link],
    ...(answer.scopes[link] ? {acquisition_scopes: {[link]: answer.scopes[link]!}} : {}),
    ...(answer.grouping === "individual" && playlist(link, index) ? {grouping: "individual" as const} : {})});
  if (links.length === 1) {
    await send(job(links[0]!, 0), server, cookies, referrer);
    return;
  }
  if (answer.grouping === "grouped") {
    await send({kind: "links", links, ...(Object.keys(answer.scopes).length ? {acquisition_scopes: answer.scopes} : {})},
      server, cookies, referrer);
    return;
  }
  // Individual transfers: one job each, under its own key. One refused does not stop the rest;
  // the person is told when any was not sent.
  let failed = 0;
  let first = "";
  for (const [index, link] of links.entries()) {
    try {
      await send(job(link, index), server);
    } catch (error) {
      failed += 1;
      first ||= error instanceof Refused ? error.key : "sendFailed";
    }
  }
  if (failed === links.length) throw new Refused(first);
  return failed ? "sendSomeFailed" : undefined;
}

/**
 * ``id`` back in the list if the person had cleared it there: they just sent it again. Only
 * while still connected with ``browserToken``: a list deleted with its connection stays deleted.
 */
async function reshow(server: string, browserToken: string, id: string): Promise<void> {
  await whileConnectedWith(server, browserToken, () => unmarkCleared(server, [id]));
}

async function sourceFor(href: string): Promise<Source> {
  if (/^magnet:\?/i.test(href)) return {kind: "magnet", magnet: href};
  const kind = captureKind(href);
  return kind ? capture(href, kind) : {kind: "links", links: [href]};
}

/** ``key``'s words; "Sent to DownloadPulse." names the server it went to when there are two or more (WS-X1). */
async function said(key: string, server?: string): Promise<string> {
  if (key === "sendDone" && server) {
    const all = await servers();
    const to = all.find((item) => item.server === server);
    if (all.length > 1 && to) return message("sendDoneTo", [to.name]);
  }
  return message(key);
}

export async function feedback(origin: Origin, key: string, ok: boolean, server?: string): Promise<void> {
  const text = await said(key, server);
  if (origin.tabId !== undefined && origin.tabId >= 0) {
    try {
      await chrome.tabs.sendMessage(origin.tabId, {type: "dp-toast", text, ok}, {frameId: origin.frameId ?? 0});
      return;
    } catch {
      // no content script there (a restricted page): the badge says it instead
    }
  }
  if (!chrome.action?.setBadgeText) return;   // a browser without a toolbar badge
  await chrome.action.setBadgeBackgroundColor?.({color: ok ? "#16a34a" : "#dc2626"});
  await chrome.action.setBadgeText({text: ok ? "✓" : "!"});
  setTimeout(() => void chrome.action.setBadgeText({text: ""}), 4000);
}

async function settle(origin: Origin, server: string | null | undefined,
                      work: (to: string | null) => Promise<string | void>): Promise<void> {
  try {
    const to = await target(server);
    const answer = await work(to);
    await feedback(origin, answer || "sendDone", true, to ?? undefined);
  } catch (error) {
    await feedback(origin, error instanceof Refused ? error.key : "sendFailed", false);
  }
}

/** A link: right-click, the hover icon, the video button, the URL-bar icon (B1, B3, B4). */
/**
 * The connection may be used (connection.ts token(): agreed to, the transport rules met) --
 * checked before anything else happens, so no file is fetched from a site for a send that
 * cannot go anywhere (store review of cd9556b: a page's buttons may still be offered for a
 * few seconds after a connection is held). send() checks again before submitting.
 */
async function mayUseConnection(server: string | null): Promise<string> {
  if (!server || !(await token(server))) throw new Refused("sendNotConnected");
  return server;
}

/** ``server``: where it goes (WS-X1); none named, the default. */
export function sendUrl(href: string, origin: Origin, allow?: Allowance, server?: string | null): Promise<void> {
  return settle(origin, server, async (to) => {
    // Only a web page or file (http, https) or a magnet is ever sent (review, 2026-11-19).
    if (!/^magnet:\?/i.test(href) && !/^https?:\/\//i.test(href)) throw new Refused("sendNothingFound");
    const chosen = await mayUseConnection(to);
    // A magnet or captured file from a page's button: within its tab's allowance.
    if (allow && (/^magnet:\?/i.test(href) || captureKind(href)) && allow(1) < 1) throw new Refused("sendPageLimit");
    const source = await sourceFor(href);
    if (source.kind === "links") return sendLinks(source.links, chosen);
    await send(source, chosen);
  });
}

/**
 * A video (the player's button; Firefox's URL-bar icon): its address -- the player's own, for an
 * embedded one -- with the person's sign-in on that site, unless switched off, and only to a
 * DownloadPulse that says it takes it (operator, 2026-11-19).
 */
export function sendVideo(href: string, origin: Origin, tab: chrome.tabs.Tab | undefined, server?: string | null): Promise<void> {
  return settle(origin, server, async (to) => {
    if (!/^https?:\/\//i.test(href)) throw new Refused("sendNothingFound");
    const chosen = await mayUseConnection(to);
    let cookies: Cookie[] = [];
    // Switched on, yet sent without them: said in the toast, never silently (review, 2026-11-19).
    let withoutSignIn = false;
    if ((await settings()).videoCookies) {
      const browserToken = await token(chosen);
      const connected = browserToken ? {server: chosen} : null;
      // A sign-in goes only over HTTPS or to this computer: never over plain HTTP, even to a
      // server on the person's network chosen on the plain-HTTP warning (review, 2026-11-19).
      try {
        if (!connected || !browserToken || !signInMayTravel(connected.server)
            || !(await capabilities(connected.server, browserToken)).videoCookies) {
          withoutSignIn = true;
        } else {
          const found = await cookiesFor(href, tab);
          cookies = found.cookies;
          withoutSignIn = found.dropped;
        }
      } catch {
        withoutSignIn = true;   // its capabilities unknown: the video goes without
      }
    }
    const said = await sendLinks([href], chosen, cookies);
    return said || (withoutSignIn ? "sendDoneWithoutSignIn" : undefined);
  });
}

/**
 * A browser download sent to DownloadPulse instead (1.0.2, background/capture.ts): its final
 * address, with the person's sign-in on that site and the page it was started from -- each only
 * when this DownloadPulse says it takes it, the sign-in only while "Send my sign-in" is on and
 * only over HTTPS or to this computer (as a video's; 1.0.4, review 2026-11-24). Settles to
 * whether DownloadPulse accepted it, and whether a sign-in on that site did not go with it
 * (``withoutSignIn``: DownloadPulse may then be given a sign-in page, not the file, so the
 * browser keeps its own copy); never a toast in a page.
 */
export async function sendDownload(href: string, referrer: string, store: {cookieStoreId?: string | undefined},
    asked = ""):
    Promise<{ok: true; said: string; sent: Sent; withoutSignIn: boolean} | {ok: false; said: string}> {
  try {
    if (!/^https?:\/\//i.test(href)) throw new Refused("sendNothingFound");
    // A browser download is held paused while it is sent: there is no time to ask, so it goes
    // to the default server (WS-X1).
    const server = await mayUseConnection(await defaultServer());
    const browserToken = await token(server);
    const connected = browserToken ? {server} : null;
    if (!connected || !browserToken) throw new Refused("sendNotConnected");
    let taken = {videoCookies: false, referrer: false, resourceNaming: false};
    try {
      const session = await capabilities(connected.server, browserToken);
      taken = {videoCookies: session.videoCookies, referrer: session.referrer, resourceNaming: session.resourceNaming};
    } catch {
      // Its capabilities unknown: the link goes alone, as any link would.
    }
    // Exactly the cookies this browser would send to that address, from the download's own
    // cookie store (a Firefox container's); the page it started from names the partition, and,
    // another site's, keeps its Strict cookies back as the browser would (1.0.8, WS-A5).
    const startedOn = /^https?:\/\//i.test(referrer) ? referrer : undefined;
    const found = await cookiesFor(href, {...(store.cookieStoreId ? {cookieStoreId: store.cookieStoreId} : {}),
      url: startedOn} as chrome.tabs.Tab, startedOn);
    // The person's "Send my sign-in" switch covers browser downloads as it does videos.
    const travels = (await settings()).videoCookies && taken.videoCookies && signInMayTravel(connected.server);
    const cookies = travels ? found.cookies : [];
    // Only when there was a sign-in that could not go with it: a public file needs none. The
    // cookies are only looked at here, to know it; none of them leaves the browser.
    const withoutSignIn = found.dropped || (!travels && found.cookies.length > 0);
    const page = taken.referrer && /^https?:\/\//i.test(referrer) && referrer.length <= 2048 ? referrer : "";
    // Where the download was asked for, when the browser was led elsewhere to fetch it: what the
    // resource is called may be there and nowhere else. Sent only to a DownloadPulse that takes it.
    // Only one DownloadPulse takes as it is (``resourceAddress``): any other would refuse the whole
    // download, so the link goes alone (AUDIT-1.0.17 R2-D2).
    const address = asked !== href ? resourceAddress(asked) : null;
    const named = taken.resourceNaming && address ? {[href]: address} : null;
    const sent = await send({kind: "links", links: [href], ...(named ? {resource_addresses: named} : {})},
      server, cookies, page);
    return {ok: true, said: withoutSignIn ? "captureDoneWithoutSignIn" : "captureDone", sent, withoutSignIn};
  } catch (error) {
    return {ok: false, said: error instanceof Refused ? error.key : "sendFailed"};
  }
}

/** A selection: its http(s) URLs as one batch, each magnet on its own (B2). */
export function sendSelection(text: string, origin: Origin, allow?: Allowance, server?: string | null): Promise<void> {
  return settle(origin, server, (to) => sendText(text, "sendNothingFound", to, (wanted) => {
    const capped = Math.min(wanted, SINGLE_LIMIT);
    return allow ? allow(capped) : capped;
  }));
}

/**
 * Quick Add in the popup (operator, 2026-11-19): the typed or pasted text sent as a selection is,
 * its result answered to the popup (which shows it on its title row) instead of a toast.
 */
export async function quickAdd(text: string, server: string | null): Promise<{ok: boolean; text: string}> {
  // Asked in DownloadPulse's own window, the popup has closed: the outcome goes to the badge too.
  const context: AskContext = {};
  try {
    const answer = await sendText(text, "quickAddNothing", server, undefined, context);
    if (context.asked) await feedback({}, answer || "sendDone", true, server ?? undefined);
    if (answer) return {ok: true, text: message(answer)};
    // With two or more servers, the one it went to is named (WS-X1).
    const all = await servers();
    const to = all.find((item) => item.server === server);
    return {ok: true, text: all.length > 1 && to ? message("quickAddDoneTo", [to.name]) : message("quickAddDone")};
  } catch (error) {
    const key = error instanceof Refused ? error.key : "sendFailed";
    if (context.asked) await feedback({}, key, false);
    return {ok: false, text: message(key)};
  }
}

async function sendText(text: string, nothing: string, server: string | null, allow?: Allowance,
                        context: AskContext = {}): Promise<string | void> {
  {
    const chosen = await mayUseConnection(server);
    const urls = extractUrls(text);
    if (!urls.length) throw new Refused(nothing);
    // Plain links go as one batch; a magnet, and a file DownloadPulse takes
    // as contents (captured), each on its own.
    const single = urls.filter((url) => /^magnet:\?/i.test(url) || captureKind(url));
    const plain = urls.filter((url) => !single.includes(url));
    const links = plain.slice(0, BATCH_LIMIT);
    // A selection's magnets and captured files: as many as it may make (Quick Add, typed in the popup: all).
    const singles = allow ? single.slice(0, single.length ? allow(single.length) : 0) : single;
    // Nothing it may still make (a tab's pages over their minute's allowance): refused, and the person told why.
    if (!links.length && !singles.length) throw new Refused("sendPageLimit");
    const said = links.length ? await sendLinks(links, chosen, [], "", context) : undefined;
    for (const url of singles) await send(await sourceFor(url), chosen);
    // More than one selection takes: the person is told, never a silent drop.
    return plain.length > BATCH_LIMIT || singles.length < single.length ? "sendSelectionCapped" : said || undefined;
  }
}
