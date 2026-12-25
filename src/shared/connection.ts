// SPDX-License-Identifier: GPL-2.0-or-later
// The stored connections and the pending pairing: their one reader and
// writer. Connections are kept by server (multi-server preparation,
// 2026-11-19): a map of server origin to its connection. Up to three (WS-X1,
// 1.0.8), each with a short name, in one display order, one of them the default
// (the storage key "activeServer", as 1.0.7 named the one in use) -- all kept in
// this browser only (servers.ts holds the rules). What is shown (server, names, the pairing's state) is in
// chrome.storage for the popup; the token and the device code are secrets
// and live only in the extension origin's IndexedDB (src/shared/secrets.ts,
// WS-E2 B10).

import {consent} from "./consent";
import {effectiveAddress, isLocal, readSession, ServerError, type Failure, type Session} from "./server";
import {SERVER_APPEARANCE} from "./appearance";
import {secret, setSecret, setSecretValue} from "./secrets";
import {SERVER_STATE, stateKey} from "./server-state";
import {forgetCleared} from "./cleared";
import {dropHistory, retainHistory} from "./history";
import {cleanName, displayNames, displayOrder, MAX_SERVERS, nameFromHost, nameProblem} from "./servers";

export interface Connection {
  server: string;
  tokenId: string;
  label: string;
  /** The account's name, as shown (never what links its history: ``correspondence``). */
  account: string;
  /**
   * Which account of this DownloadPulse the connection is (its session's ``account.correspondence``,
   * AUDIT-1.0.17 R2-1): what this browser's local history is kept and restored by (history.ts).
   * Absent from a DownloadPulse that names none (older): such a connection keeps and restores none.
   */
  correspondence?: string;
  /**
   * Set when the same token's session answer named a correspondence other than the one held
   * (``reconcileCorrespondence``: e.g. a backup from before correspondence restored there, which
   * gives each account a new one while its tokens still work): the connection then keeps and
   * restores no history, and learns none, until it is paired again (a new record).
   */
  correspondenceWithheld?: true;
  /** Plain HTTP to a server on the private network, chosen by the person on the warning screen. */
  plainHttp?: boolean;
}

/**
 * Whether a saved connection may be used now (store review, 2026-11-18): the
 * disclosure agreed to (at its current version), and the server reached as the
 * transport rules allow -- a connection saved before them, or by an older
 * build, is held until it meets them.
 *   ok          usable;
 *   consent     the disclosure must be agreed to first;
 *   plain-http  a private-network server over plain HTTP, not yet chosen on the warning;
 *   insecure    plain HTTP across the internet: never usable.
 */
export type ConnectionState = "ok" | "consent" | "plain-http" | "insecure";

export async function connectionState(value: Connection): Promise<ConnectionState> {
  const address = await effectiveAddress(value.server);
  if (!address || address.transport === "public-http") return "insecure";
  if (!(await consent())) return "consent";
  if (address.transport === "lan-http" && !value.plainHttp) return "plain-http";
  return "ok";
}

// The background alone changes the connections and what is kept for them (AUDIT-1.0.20 R2-D2). Every such
// write runs there one after another, each reading what the one before it wrote: with more than one
// server, two writes never lose one another's change (review, 2026-11-19). The turn is this one context's,
// so an extension page takes no part in it: it asks (connection-change.ts), and here it can only read.
let writing: Promise<unknown> = Promise.resolve();
/** In an extension page: how it has the background finish what a read would otherwise write. */
let settledByBackground: (() => Promise<void>) | null = null;

/** This context is an extension page's: from now on it changes nothing itself. */
export function changedByBackground(settle: () => Promise<void>): void {
  settledByBackground = settle;
}

function serialized<T>(write: () => Promise<T>): Promise<T> {
  if (settledByBackground) return Promise.reject(new Error("Only the background changes connections"));
  const next = writing.then(write);
  writing = next.catch(() => undefined);
  return next;
}

/**
 * The person chose plain HTTP for ``server``'s saved private-network connection (the warning screen): for the
 * one the popup named as they chose (``tokenId``), never for another connected there since.
 */
export function choosePlainHttp(server: string, tokenId: string): Promise<void> {
  return serialized(async () => {
    const value = await connection(server);
    if (value?.tokenId !== tokenId) return;
    const all = await connections();
    await chrome.storage.local.set({[CONNECTIONS]: {...all, [value.server]: {...value, plainHttp: true}}});
  });
}

export type Pairing =
  | {state: "probing"}
  | {state: "not_found"}
  | {state: "found"; server: string}
  | {state: "waiting"; server: string; userCode: string; expiresAt: number}
  // A secure pairing or a connection being secured (AC-01): the three numbers to compare with
  // DownloadPulse's window, then -- once the person said they match -- waiting for its approval there.
  | {state: "comparing" | "confirming"; server: string; numbers: number[]; expiresAt: number; upgrade: boolean}
  | {state: "failed"; failure: Failure};

/** An earlier build's single connection (and, from WS-E1, its token in chrome.storage): read once, then moved. */
const LEGACY_CONNECTION = "connection";
const CONNECTIONS = "connections";
/** The default server: every send that names no server goes to it (1.0.7: the one in use). */
const ACTIVE = "activeServer";
const PAIRING = "pairing";
/** The display order (server origins), each server's short name and its page ID (WS-X1): this browser only. */
const ORDER = "serverOrder";
const NAMES = "serverNames";
const IDS = "serverIds";
/** Each server's browser notifications, by origin (1.0.17, EC09): this browser only. */
const NOTIFY = "serverNotify";

/** Where a server's browser token is kept (IndexedDB, secrets.ts). */
const tokenSlot = (server: string): `token@${string}` => `token@${server}`;

/** Every saved connection, by server origin; an earlier build's single one is moved in on first read. */
let migrating: Promise<void> | null = null;

export async function connections(): Promise<Record<string, Connection>> {
  // An earlier build's connection is moved in once: concurrent readers share that one move.
  if ((await chrome.storage.local.get(LEGACY_CONNECTION))[LEGACY_CONNECTION]) {
    migrating ??= (settledByBackground ?? migrateLegacy)().finally(() => { migrating = null; });
    await migrating;
  }
  return {...(((await chrome.storage.local.get(CONNECTIONS))[CONNECTIONS] as Record<string, Connection> | undefined) ?? {})};
}

async function migrateLegacy(): Promise<void> {
  const stored = await chrome.storage.local.get([CONNECTIONS, LEGACY_CONNECTION]);
  const all = {...((stored[CONNECTIONS] as Record<string, Connection> | undefined) ?? {})};
  const legacy = stored[LEGACY_CONNECTION] as (Connection & {token?: string}) | undefined;
  if (legacy?.server) {
    const {token: inStorage, ...shown} = legacy;
    // The token: WS-E1 kept it in chrome.storage; later builds in IndexedDB's single slot.
    const moved = inStorage || (await secret("token"));
    if (moved) await setSecret(tokenSlot(shown.server), moved);
    await setSecret("token", null);
    all[shown.server] = shown;
    await chrome.storage.local.set({[CONNECTIONS]: all, [ACTIVE]: shown.server});
    await chrome.storage.local.remove(LEGACY_CONNECTION);
    // That build's session state was not kept by server: it is fetched again.
    await chrome.storage.session.remove(["jobs", "jobsCursor", "jobsNotified", "reach", "jobsCleared"]);
  }
}

/** The saved servers in display order (a 1.0.7 connection's: the order they were stored in). */
export async function serverOrder(): Promise<string[]> {
  const all = await connections();
  return displayOrder(Object.keys(all), (await chrome.storage.local.get(ORDER))[ORDER] as string[] | undefined);
}

/** The default server, if any: the one chosen (1.0.7's one in use), else the first in display order. */
export async function defaultServer(): Promise<string | null> {
  const all = await connections();
  const chosen = (await chrome.storage.local.get(ACTIVE))[ACTIVE] as string | undefined;
  if (chosen && all[chosen]) return chosen;
  return (await serverOrder())[0] ?? null;
}

/** A saved server as the person's views show it. ``id``: what a page may call it (meaningless outside the extension). */
export interface Server extends Connection { name: string; id: string; isDefault: boolean }

/**
 * Every saved server, in display order, each with its short name and page ID. A server without an
 * ID yet (saved before IDs, or by a write that raced the upgrade) gets one now, kept: an ID is
 * never empty, so a page's list or a menu item always names a server it can be told apart by.
 */
export async function servers(): Promise<Server[]> {
  const found = await readServers();
  if (found.every((item) => item.id)) return found;
  if (settledByBackground) {
    await settledByBackground();
    return readServers();
  }
  await serialized(async () => {
    const all = await connections();
    const ids = {...(((await chrome.storage.local.get(IDS))[IDS] as Record<string, string> | undefined) ?? {})};
    let added = false;
    for (const server of Object.keys(all)) {
      if (ids[server]) continue;
      ids[server] = newId();
      added = true;
    }
    if (added) await chrome.storage.local.set({[IDS]: ids});
  });
  return readServers();
}

/** ``servers()`` as stored, without writing (also inside a write already under way). */
async function readServers(): Promise<Server[]> {
  const all = await connections();
  const stored = await chrome.storage.local.get([ORDER, NAMES, IDS, ACTIVE]);
  const order = displayOrder(Object.keys(all), stored[ORDER] as string[] | undefined);
  const names = displayNames(order, (stored[NAMES] as Record<string, string> | undefined) ?? {});
  const ids = (stored[IDS] as Record<string, string> | undefined) ?? {};
  const chosen = stored[ACTIVE] as string | undefined;
  const fallback = chosen && all[chosen] ? chosen : order[0];
  return order.map((server) => ({...all[server]!, name: names[server]!, id: ids[server] ?? "", isDefault: server === fallback}));
}

/** The server a page named by its ID, if that ID is one of the saved servers' (never an address). */
export async function serverForId(id: unknown): Promise<string | null> {
  if (typeof id !== "string" || !id) return null;
  return (await servers()).find((server) => server.id === id)?.server ?? null;
}

/** The server that becomes the default when ``server`` (the default) goes: the next in display order, else the first. */
export function successor(order: readonly string[], server: string): string | null {
  const rest = order.filter((item) => item !== server);
  const at = order.indexOf(server);
  return rest[at] ?? rest[0] ?? null;
}

/** A saved connection: ``server``'s. Every caller names its server (WS-X1). */
export async function connection(server: string): Promise<Connection | null> {
  return (await connections())[server] ?? null;
}

/**
 * A server's browser token: background only (content scripts never ask for it), and only while
 * that connection may be used (connectionState): every request that carries it goes through here.
 */
export async function token(server: string): Promise<string | null> {
  const value = await connection(server);
  if (!value || (await connectionState(value)) !== "ok") return null;
  return secret(tokenSlot(value.server));
}

/**
 * The token that revokes ``server``'s connection on Disconnect (EXT-6): also while the connection
 * is held for the disclosure or the plain-HTTP choice -- the person is removing it, and the server
 * should forget this browser too -- but never over plain HTTP across the internet.
 */
export async function revocationToken(server: string): Promise<string | null> {
  const value = await connection(server);
  if (!value || (await connectionState(value)) === "insecure") return null;
  return secret(tokenSlot(value.server));
}

/** The default server is now ``server`` (☆ in the popup). The display order is not changed. */
export function setDefaultServer(server: string): Promise<void> {
  return serialized(async () => {
    if (!(await connections())[server]) return;
    await chrome.storage.local.set({[ACTIVE]: server});
  });
}

/** The display order, as the person arranged it (the default is not changed). */
export function setServerOrder(order: readonly string[]): Promise<void> {
  return serialized(async () => {
    await chrome.storage.local.set({[ORDER]: displayOrder(Object.keys(await connections()), order)});
  });
}

/** ``server`` renamed (this browser only): refused when blank or another server's name. */
export function renameServer(server: string, typed: string): Promise<"blank" | "duplicate" | null> {
  return serialized(async () => {
    const all = await readServers();
    if (!all.some((item) => item.server === server)) return null;
    const problem = nameProblem(typed, all.filter((item) => item.server !== server).map((item) => item.name));
    if (problem) return problem;
    const names = ((await chrome.storage.local.get(NAMES))[NAMES] as Record<string, string> | undefined) ?? {};
    await chrome.storage.local.set({[NAMES]: {...names, [server]: cleanName(typed)}});
    return null;
  });
}

const newId = (): string => crypto.randomUUID();

/**
 * 1.0.7's storage made 1.0.8's (on install or update): each server gets the name its host gives
 * it and a page ID, the stored order becomes the display order, and the server in use stays
 * the default. Nothing visible changes for one server. Safe to repeat.
 */
export function upgradeConnections(): Promise<void> {
  return serialized(async () => {
    const all = await connections();
    const stored = await chrome.storage.local.get([ORDER, NAMES, IDS]);
    const order = displayOrder(Object.keys(all), stored[ORDER] as string[] | undefined);
    const names = displayNames(order, (stored[NAMES] as Record<string, string> | undefined) ?? {});
    const ids = {...((stored[IDS] as Record<string, string> | undefined) ?? {})};
    for (const server of order) ids[server] ||= newId();
    // Each server connected before notifications were its own keeps the one choice they all had
    // (EC09): written once, never over a server's own.
    const notify = await storedNotify();
    const legacy = await legacyNotify();
    for (const server of order) notify[server] ??= {...legacy};
    await chrome.storage.local.set({[ORDER]: order, [NAMES]: names,
      [IDS]: Object.fromEntries(order.map((server) => [server, ids[server]!])),
      [NOTIFY]: Object.fromEntries(order.map((server) => [server, notify[server]!]))});
  });
}

/**
 * ``write`` -- what was read with ``browserToken`` -- only while ``server`` is still connected
 * with that very token, in turn with every connection change (all are the background's): a read that was in flight when
 * this browser disconnected (or reconnected as another identity) never writes the old
 * identity's state back (operator, 2026-11-22). Answers whether it was written.
 */
export function whileConnectedWith(server: string, browserToken: string, write: () => Promise<void>): Promise<boolean> {
  return serialized(async () => {
    if ((await token(server)) !== browserToken) return false;
    await write();
    return true;
  });
}

/** Whether one more server may be connected (a saved one may always be connected again). */
export async function mayConnect(server: string): Promise<boolean> {
  const all = await connections();
  return server in all || Object.keys(all).length < MAX_SERVERS;
}

/**
 * A new or renewed connection to ``value.server``. A new one joins the end of the display order
 * with the name its host gives it, and is the default only if there is none (the first server).
 * A fourth server is refused (``too_many``): nothing is saved.
 *
 * Renewed as another account (AUDIT-1.0.17 R2-2: Add server for an address already saved, signed
 * in as someone else), what this browser holds of the outgoing account is kept only as ITS
 * history and leaves the connection, as a removal's does (``forget``), before the new token is
 * kept: its listed downloads, cursors, notifications seen, queue order and cleared marks. A write
 * still under way for the outgoing token finds the new one and writes nothing
 * (``whileConnectedWith``). The same account renewed keeps all of it. "The same account" is
 * only ever both correspondences equal: one DownloadPulse cannot vouch for (an older one names
 * none), never a display name, is taken as another account.
 *
 * With no connection saved there, nothing kept under that address is this connection's, whoever it
 * was kept for: a removal that was cut short left it (the background script ended in the middle, or a popup before 1.0.22).
 * It goes before the new token is kept, and into no history (AUDIT-1.0.20 R2-D2a). What is kept for a
 * server is therefore always its saved connection's own account's, never merely its address's.
 */
export function saveConnection(value: Connection, browserToken: string): Promise<void> {
  return serialized(async () => {
    const all = await connections();
    if (!(value.server in all) && Object.keys(all).length >= MAX_SERVERS) throw new ServerError("too_many");
    const outgoing = all[value.server];
    if (!outgoing) await clearState(value.server);
    else if (!sameAccount(outgoing, value)) await leave(outgoing, Object.keys(all).length);
    await setSecret(tokenSlot(value.server), browserToken);
    const stored = await chrome.storage.local.get([ORDER, NAMES, IDS, ACTIVE]);
    const order = displayOrder(Object.keys(all), stored[ORDER] as string[] | undefined);
    const names = displayNames(order, (stored[NAMES] as Record<string, string> | undefined) ?? {});
    const ids = {...((stored[IDS] as Record<string, string> | undefined) ?? {})};
    if (!order.includes(value.server)) {
      order.push(value.server);
      names[value.server] = nameFromHost(value.server, Object.values(names));
    }
    ids[value.server] ||= newId();
    // Its notifications (EC09), once: a new connection gets its kind's defaults; a renewed one keeps its
    // own, or (connected before they were its own) the one choice every server had.
    const notify = await storedNotify();
    notify[value.server] ??= value.server in all ? await legacyNotify() : newNotify(value.server);
    const chosen = stored[ACTIVE] as string | undefined;
    await chrome.storage.local.set({[CONNECTIONS]: {...all, [value.server]: value}, [ORDER]: order, [NAMES]: names,
      [IDS]: ids, [NOTIFY]: notify, ...(chosen && all[chosen] ? {} : {[ACTIVE]: value.server})});
  });
}

/**
 * ``server``'s account correspondence, reconciled with a session answer to ``browserToken``
 * (AUDIT-1.0.17 R2-1): ``observed`` is what that answer established (``readSession``: ``null``
 * when it names none, or names one without the capability or in another form). Only a
 * successful answer is ever passed -- an unavailable one is no evidence of anything -- and only
 * while the connection still holds that very token: an answer to a replaced connection changes
 * nothing.
 *   none held, one observed      learnt (saved by an earlier build, or from a DownloadPulse
 *                                updated since);
 *   the same                     nothing;
 *   none observed                the held one is dropped: a DownloadPulse that no longer names
 *                                it restores no history by a cached value (learnt again if it does);
 *   another observed             never adopted: the held one is dropped and the connection
 *                                withheld (``correspondenceWithheld``) until it is paired again.
 * It is never a credential or a pairing proof: it only keys this browser's own history.
 */
export function reconcileCorrespondence(server: string, browserToken: string, observed: string | null): Promise<boolean> {
  return whileConnectedWith(server, browserToken, async () => {
    const all = await connections();
    const saved = all[server];
    if (!saved || saved.correspondenceWithheld || saved.correspondence === (observed ?? undefined)) return;
    let next: Connection;
    if (!observed) {
      const {correspondence: _dropped, ...rest} = saved;
      next = rest;
    } else if (!saved.correspondence) {
      next = {...saved, correspondence: observed};
    } else {
      const {correspondence: _dropped, ...rest} = saved;
      next = {...rest, correspondenceWithheld: true};
    }
    await chrome.storage.local.set({[CONNECTIONS]: {...all, [server]: next}});
  });
}

function sameAccount(a: Connection, b: Connection): boolean {
  return Boolean(a.correspondence) && a.correspondence === b.correspondence;
}

/**
 * ``outgoing``'s account leaves its connection (removed, or renewed as another account): what its
 * list shows now stays, dormant, as that account's history (1.0.19, history.ts; read before its
 * list and what was cleared go), and the rest of this browser session's state of it goes.
 */
async function leave(outgoing: Connection, servers: number): Promise<void> {
  await retainHistory(outgoing.server, outgoing.correspondence, servers);
  await clearState(outgoing.server);
}

/** Everything kept for the connection at ``target``, but its account's history. */
async function clearState(target: string): Promise<void> {
  await chrome.storage.session.remove(SERVER_STATE.map((name) => stateKey(target, name)));
  await forgetCleared(target);
  const focus = (await chrome.storage.session.get("focusServer"))["focusServer"];
  if (focus === target) await chrome.storage.session.remove(["focusJob", "focusServer"]);
}

/** What a DownloadPulse takes with a link: its session's capabilities. */
export type Capabilities = Pick<Session, "videoCookies" | "referrer" | "submissionIntent" | "telemetry" | "input"
  | "queueOrder" | "resourceNaming" | "trust" | "secured">;

/**
 * ``server``'s capabilities as its session last said, kept with its other state for this
 * browser session (server-state.ts) and cleared with the connection. Every read of the session
 * keeps them (pairing, the appearance refresh), so sending -- a browser download held paused
 * while it is sent -- never asks again (1.0.3); they are read here only when none are kept yet
 * (the browser restarted since). Written only while still connected with ``browserToken``, and
 * only when changed (an open popup redraws on every change).
 */
export function keepCapabilities(server: string, browserToken: string, session: Capabilities): Promise<boolean> {
  const value: Capabilities = {videoCookies: session.videoCookies, referrer: session.referrer,
    submissionIntent: session.submissionIntent, telemetry: session.telemetry, input: session.input,
    queueOrder: session.queueOrder, resourceNaming: session.resourceNaming, trust: session.trust,
    secured: session.secured};
  const key = stateKey(server, "capabilities");
  return whileConnectedWith(server, browserToken, async () => {
    const kept = (await chrome.storage.session.get(key))[key] as Capabilities | undefined;
    if (kept?.videoCookies !== value.videoCookies || kept?.referrer !== value.referrer
        || kept?.submissionIntent !== value.submissionIntent || kept?.telemetry !== value.telemetry
        || kept?.input !== value.input || kept?.queueOrder !== value.queueOrder
        || kept?.resourceNaming !== value.resourceNaming
        || kept?.trust !== value.trust || kept?.secured !== value.secured) {
      await chrome.storage.session.set({[key]: value});
    }
  });
}

/** ``server``'s capabilities as kept now, without asking (``null``: none kept yet). */
export async function keptCapabilities(server: string): Promise<Capabilities | null> {
  const key = stateKey(server, "capabilities");
  return ((await chrome.storage.session.get(key))[key] as Capabilities | undefined) ?? null;
}

/** ``server``'s kept capabilities dropped (a send carrying them was refused): read again when next needed. */
export function forgetCapabilities(server: string, browserToken: string): Promise<boolean> {
  return whileConnectedWith(server, browserToken, () => chrome.storage.session.remove(stateKey(server, "capabilities")));
}

export async function capabilities(server: string, browserToken: string): Promise<Capabilities> {
  const key = stateKey(server, "capabilities");
  const kept = (await chrome.storage.session.get(key))[key] as Capabilities | undefined;
  // Kept by an earlier version, before it knew to ask: read again, never assumed.
  if (kept && typeof kept.submissionIntent === "boolean" && typeof kept.telemetry === "boolean"
      && typeof kept.input === "boolean" && typeof kept.queueOrder === "boolean"
      && typeof kept.resourceNaming === "boolean"
      && typeof kept.trust === "boolean" && typeof kept.secured === "boolean") return kept;
  const session = await readSession(server, browserToken);
  await keepCapabilities(server, browserToken, session);
  await reconcileCorrespondence(server, browserToken, session.account.correspondence);
  return {videoCookies: session.videoCookies, referrer: session.referrer, submissionIntent: session.submissionIntent,
    telemetry: session.telemetry, input: session.input, queueOrder: session.queueOrder,
    resourceNaming: session.resourceNaming, trust: session.trust, secured: session.secured};
}

export async function pairing(): Promise<Pairing | null> {
  return ((await chrome.storage.session.get(PAIRING))[PAIRING] as Pairing | undefined) ?? null;
}

export async function setPairing(value: Pairing | null, deviceCode?: string): Promise<void> {
  if (value === null) {
    await chrome.storage.session.remove(PAIRING);
    await setSecret("device", null);
    return;
  }
  if (deviceCode !== undefined) await setSecret("device", deviceCode);
  await chrome.storage.session.set({[PAIRING]: value});
}

export async function deviceCode(): Promise<string | null> {
  return secret("device");
}

/**
 * Forget ``server``'s connection here, and only it: its token, what is shown, its name and
 * place, and its cached downloads. Another server's connection and state are kept; if the
 * default is forgotten, the next in display order becomes the default. ``revoked``:
 * DownloadPulse no longer accepts the token (disconnected there), which the popup then says
 * when no server is left.
 */
export function forgetConnection(revoked: boolean, server: string): Promise<void> {
  return serialized(() => forget(revoked, server));
}

/**
 * ``server``'s connection is plain HTTP across the internet: never usable. Judged again here, in turn, then
 * the refusal recorded (the popup says it) and the connection forgotten. The popup only asks for it, so one
 * closed meanwhile interrupts nothing.
 */
export function forgetInsecure(server: string): Promise<void> {
  return serialized(async () => {
    const value = await connection(server);
    if (!value || (await connectionState(value)) !== "insecure") return;
    // Said once: a write redraws the popup, which asks again while the connection is there.
    const said = await pairing();
    if (!(said?.state === "failed" && said.failure === "insecure_refused")) {
      await setPairing({state: "failed", failure: "insecure_refused"});
    }
    await forget(false, server);
  });
}

/**
 * A 401 answered to a request sent with ``browserToken``: ``server`` is forgotten only while it is
 * still connected with that very token. A connection re-paired while the request was in flight
 * holds a new token the server accepts, and is kept (1.0.9, WS-X1 review note).
 */
export function forgetConnectionRefused(server: string, browserToken: string): Promise<void> {
  return serialized(async () => {
    if ((await token(server)) === browserToken) await forget(true, server);
  });
}

async function forget(revoked: boolean, target: string): Promise<void> {
  const all = await connections();
  if (!all[target]) {
    await setSecret(tokenSlot(target), null);
    return;
  }
  const order = await serverOrder();
  const wasDefault = target === (await defaultServer());
  await setSecret(tokenSlot(target), null);
  await setSecret(`identity@${target}`, null);   // whether it proves its identity, for that token (identity.ts)
  await setSecretValue(`trust@${target}`, null);  // its secured connection's trust key (trust.ts)
  const {[target]: _forgotten, ...rest} = all;
  const next = wasDefault ? successor(order, target) : null;
  const stored = await chrome.storage.local.get([NAMES, IDS, NOTIFY, SERVER_APPEARANCE]);
  const {[target]: _name, ...names} = (stored[NAMES] as Record<string, string> | undefined) ?? {};
  const {[target]: _id, ...ids} = (stored[IDS] as Record<string, string> | undefined) ?? {};
  // Its notifications and its appearance go with it: connected again, it is a new connection (EC09, EC06).
  const {[target]: _notify, ...notify} = (stored[NOTIFY] as Record<string, Notify> | undefined) ?? {};
  const {[target]: _look, ...looks} = (stored[SERVER_APPEARANCE] as Record<string, unknown> | undefined) ?? {};
  // The connections and the default change in one write: no reader ever sees a default
  // whose connection is already gone.
  await chrome.storage.local.set({[CONNECTIONS]: rest, [ORDER]: order.filter((item) => item !== target),
    [NAMES]: names, [IDS]: ids, [NOTIFY]: notify, [SERVER_APPEARANCE]: looks, ...(wasDefault && next ? {[ACTIVE]: next} : {})});
  if (wasDefault) {
    await chrome.storage.local.remove(["appearance", ...(next ? [] : [ACTIVE])]);
    await chrome.storage.session.remove(["focusJob", "focusServer"]);
  }
  // What its list shows now stays, dormant, for this server connected again with this account.
  await leave(all[target], Object.keys(all).length);
  // The last server gone: the popup says why (with others left, it shows them).
  const last = Object.keys(rest).length === 0;
  if (revoked && last) await chrome.storage.session.set({[PAIRING]: {state: "failed", failure: "unauthorized"} satisfies Pairing});
}

/**
 * Restored history rows removed from the list (history.ts ``dropHistory``): from the history they were
 * shown from -- ``server`` with ``correspondence``, as the popup listed them -- in turn with every
 * connection change. Bound to that history, never to whatever is connected by the time it is written,
 * so another account's history (which may hold the same download IDs) is never touched.
 */
export function historyDropped(server: string, correspondence: string, ids: readonly string[]): Promise<void> {
  return serialized(() => dropHistory(server, correspondence, ids));
}

// ── each server's browser notifications (1.0.17, EC09) ──────────────────

/** The three kinds a download's notification is (monitor.ts ``notice``). */
export type NotifyKind = "completed" | "failed" | "attention";
export type Notify = Record<NotifyKind, boolean>;
export const NOTIFY_KINDS: readonly NotifyKind[] = ["completed", "failed", "attention"];

/** A stored choice, as written by this owner: three booleans, else none. */
function wellFormed(value: unknown): Notify | null {
  const given = value as Partial<Notify> | null;
  return given && typeof given === "object" && NOTIFY_KINDS.every((kind) => typeof given[kind] === "boolean")
    ? {completed: given.completed!, failed: given.failed!, attention: given.attention!} : null;
}

async function storedNotify(): Promise<Record<string, Notify>> {
  const stored = (await chrome.storage.local.get(NOTIFY))[NOTIFY] as Record<string, unknown> | undefined;
  return Object.fromEntries(Object.entries(stored ?? {}).flatMap(([server, value]) => {
    const notify = wellFormed(value);
    return notify ? [[server, notify]] : [];
  }));
}

/**
 * The one choice every server had before (settings.ts ``notify``, each kind on unless switched off):
 * read only to carry it to the servers connected then. Never written again, so an earlier version
 * of the extension, installed again, still finds it.
 */
async function legacyNotify(): Promise<Notify> {
  const stored = ((await chrome.storage.local.get("settings"))["settings"] as {notify?: Partial<Notify>} | undefined)?.notify;
  return Object.fromEntries(NOTIFY_KINDS.map((kind) => [kind, typeof stored?.[kind] === "boolean" ? stored[kind]! : true])) as Notify;
}

/**
 * A newly connected server's choice (operator, EC09): DownloadPulse on this computer says its own
 * status there, so none; a server elsewhere, its finished and needs-attention downloads. "This
 * computer" is ``isLocal``, the one test of a loopback address: a server on the network is elsewhere.
 */
function newNotify(server: string): Notify {
  return isLocal(server) ? {completed: false, failed: false, attention: false} : {completed: true, failed: false, attention: true};
}

/**
 * ``server``'s notifications: its own choice. A saved server without one yet (connected before they
 * were its own, the upgrade not written yet) has the one choice every server had, as the upgrade gives it.
 */
export async function notifications(server: string): Promise<Notify> {
  return (await storedNotify())[server] ?? legacyNotify();
}

/** Every saved server's notifications, by origin (Settings). */
export async function everyNotify(): Promise<Record<string, Notify>> {
  const stored = await storedNotify();
  const legacy = await legacyNotify();
  return Object.fromEntries(Object.keys(await connections()).map((server) => [server, stored[server] ?? {...legacy}]));
}

/** One kind of ``server``'s notifications switched on or off (Settings), while it is saved. */
export function setNotify(server: string, kind: NotifyKind, on: boolean): Promise<void> {
  return serialized(async () => {
    if (!((await connections())[server]) || !NOTIFY_KINDS.includes(kind)) return;
    const notify = await storedNotify();
    notify[server] = {...(notify[server] ?? await legacyNotify()), [kind]: on};
    await chrome.storage.local.set({[NOTIFY]: notify});
  });
}
