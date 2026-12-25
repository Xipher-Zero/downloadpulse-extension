// SPDX-License-Identifier: GPL-2.0-or-later
// The toolbar dropdown (WS-E1, WS-E3, WS-E4; operator correctives
// 2026-11-18): the connection or the pending pairing, this browser's sent
// downloads, and the extension's settings as a view of the dropdown itself.
// Built a second time as the browser's settings page for the extension
// (body[data-standalone="settings"], scripts/build.mjs): the same settings.
// It acts only by asking the background. A remote server's access is
// requested here, on the person's click (L20).

import {appearance, applyAppearance, serverAppearances, type Appearance} from "../shared/appearance";
import {
  connection, connections, connectionState, defaultServer, everyNotify, keptCapabilities,
  NOTIFY_KINDS, pairing,
  servers, serverOrder, setPairing, successor, type Notify, type NotifyKind,
  type Server,
} from "../shared/connection";
import {asExtensionPage, changeConnection} from "../shared/connection-change";
import {themedServerIcon} from "../shared/server-icon";
import {MAX_SERVERS, moved, NAME_MAX} from "../shared/servers";
import {isStateKey, stateKey} from "../shared/server-state";
import {clearedFor, isCleared, markCleared} from "../shared/cleared";
import {shownHistory, type HistoryRow} from "../shared/history";
import {listOrder, queuePlaced} from "../shared/list-order";
import {glyph, placeGlyphs, type GlyphName} from "../shared/glyphs";
import {localize, message} from "../shared/i18n";
import {jobName} from "../shared/job-name";
import {jobControl, type JobControl} from "../shared/job-control";
import {jobSpeedSlot} from "../shared/speed";
import {consented, recordConsent} from "../shared/consent";
import {active, effectiveAddress, isLocal, isSharedAddressRange, LOCAL_ORIGINS, unsettled, type Failure, type Job, type Live} from "../shared/server";
import {fileTypes, isOffSite, saveSettings, settings, siteOf, type Settings} from "../shared/settings";
import {replacesLive} from "./live-order";

asExtensionPage();   // it reads the connections; every change to them is asked of the background

const FAILURE_KEYS: Record<Failure, string> = {
  unreachable: "failureUnreachable", certificate: "failureCertificate", not_downloadpulse: "failureNotDownloadPulse",
  too_old: "failureTooOld", denied: "failureDenied", expired: "failureExpired", permission: "failurePermission",
  unauthorized: "failureUnauthorized", failed: "failureFailed",
  https_only: "failureHttpsOnly", insecure_refused: "failureInsecureRefused", blocked: "failureBlocked",
  setup_incomplete: "failureSetupIncomplete", too_many: "failureTooMany",
  trust_failed: "failureTrustFailed", not_secured: "failureNotSecured",
};
const PRIVACY_URL = "https://downloadpulse.net/privacy";

// A screen of the dropdown's own before anything is sent: the disclosure, or the plain-HTTP choice.
let screen: "disclosure" | "insecure" | null = null;
let insecureTarget = "";
// How long the last look at DownloadPulse says anything: older, it is looked at again.
const REACH_FRESH_MS = 15_000;

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const standalone = document.body.dataset["standalone"] === "settings";
let view: "main" | "settings" = standalone ? "settings" : "main";

function show(state: string): void {
  for (const section of document.querySelectorAll<HTMLElement>("[data-state]")) {
    section.hidden = view !== "main" || section.dataset["state"] !== state;
  }
  $("[data-view='settings']").hidden = view !== "settings";
  $("[data-action='back']").hidden = view !== "settings" || standalone;
  $("[data-action='settings']").hidden = view === "settings";
}

function text(selector: string, value: string): void {
  const element = document.querySelector<HTMLElement>(selector);
  if (element) element.textContent = value;
}

/** A Settings connection value: on one line, cut with an ellipsis (1.0.14), so the whole of it is its tooltip. */
function fact(selector: string, value: string): void {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) return;
  element.textContent = value;
  element.title = value;
}

/** The server as a person knows it: DownloadPulse on this computer is named, never its loopback address. */
function serverName(server: string): string {
  return isLocal(server) ? message("popupLocalInstance") : server;
}

// ── each server's identity icon (1.0.17, EC06) ──────────────────────────

/** Each connected server's own appearance, by origin, as last read from it (appearance.ts). */
let looks: Record<string, Appearance> = {};
/**
 * DownloadPulse's mark (logo.svg, as the title row draws it) in ``server``'s own appearance: the one
 * identity icon beside a server's name everywhere it is named (shared/server-icon.ts). ``null`` while
 * the server has said none (an older DownloadPulse, or not read yet): the name shows alone.
 */
function serverIcon(server: string): SVGSVGElement | null {
  const look = looks[server];
  const mark = document.querySelector<SVGSVGElement>("svg.dp-brand__logo");
  return look && mark ? themedServerIcon(mark, look) : null;
}

/** A server's name with its icon before it, for a title (Settings' cards). */
function namedServer(server: string, name: string): HTMLElement[] {
  const icon = serverIcon(server);
  return icon ? [icon as unknown as HTMLElement, span("dp-server-name", name)] : [span("dp-server-name", name)];
}

// ── the connection's status ─────────────────────────────────────────────

/**
 * ``trust``: DownloadPulse on this computer answers, but cannot prove this browser's secured
 * connection (AC-01) -- never shown as unreachable; offered Connect again.
 */
type Reach = "ok" | "checking" | "unreachable" | "trust";

/**
 * Each server's last look, by origin, two ways (1.0.14):
 * - ``fresh``: answered, not answered, or too old to say (checking). What may be chosen (the ▾
 *   menus) follows it, as before; nothing is ever sent on it either way -- every send checks the
 *   connection and DownloadPulse's identity itself.
 * - ``shown``: the last look whatever its age, ``checking`` only before the first. What the
 *   popup draws, so opening it shows the last known status at once instead of resetting to
 *   checking; the looks it starts then change a dot only when the answer changes.
 */
async function reaches(list: readonly Server[]): Promise<{fresh: Record<string, Reach>; shown: Record<string, Reach>}> {
  const stored = await chrome.storage.session.get(list.map((item) => stateKey(item.server, "reach")));
  const fresh: Record<string, Reach> = {}, shown: Record<string, Reach> = {};
  for (const item of list) {
    const reach = stored[stateKey(item.server, "reach")] as {ok: boolean; at: number; trust?: boolean; lost?: boolean} | undefined;
    const said: Reach = !reach ? "checking" : reach.ok ? "ok" : reach.trust ? "trust" : "unreachable";
    lostNow[item.server] = Boolean(reach?.ok && reach.lost);
    shown[item.server] = said;
    fresh[item.server] = reach && Date.now() - reach.at <= REACH_FRESH_MS ? said : "checking";
  }
  return {fresh, shown};
}

/**
 * The status row. One server: as 1.0.7 (its dot and its words). Two or more (WS-X1): a dot per
 * server in display order -- reachability only, never an identity colour -- and the summary
 * ("Connected", "2 of 3 connected", "Unreachable"); the list's dots follow.
 */
async function renderReach(): Promise<void> {
  const element = document.querySelector<HTMLElement>('[data-testid="reach"]');
  if (!element) return;
  const list = await servers();
  if (!list.length) return;
  const {shown: states} = await reaches(list);
  shownNow = states;
  const downloading = await downloadingServers(list.map((item) => item.server), states);
  downloadingNow = downloading;
  const dots = $('[data-testid="dots"]');
  if (list.length === 1) {
    const state = states[list[0]!.server]!;
    if (dots.children.length !== 1 || (dots.firstElementChild as HTMLElement).dataset["reach"]) {
      const dot = span("dp-conn__dot", "");
      dot.setAttribute("aria-hidden", "true");
      dots.replaceChildren(dot);
      delete dots.dataset["servers"];
    }
    if (element.dataset["reach"] !== state) element.dataset["reach"] = state;
    breathe(dots.firstElementChild as HTMLElement, downloading.has(list[0]!.server));
    text('[data-testid="reach-text"]', message(state === "ok" ? "popupConnected" : state === "unreachable"
      ? "popupUnreachable" : state === "trust" ? "popupTrustInvalid" : "popupChecking"));
    renderTrust(states);
    return;
  }
  // The same servers as drawn: their dots are updated in place, so a breathing dot keeps its phase.
  const order = list.map((item) => item.server).join("\n");
  if (dots.dataset["servers"] !== order) {
    dots.dataset["servers"] = order;
    dots.replaceChildren(...list.map(() => {
      const dot = span("dp-conn__dot dp-conn__dot--server", "");
      dot.setAttribute("aria-hidden", "true");
      return dot;
    }));
  }
  list.forEach((item, index) => {
    const dot = dots.children[index] as HTMLElement;
    if (dot.dataset["reach"] !== states[item.server]) dot.dataset["reach"] = states[item.server]!;
    breathe(dot, downloading.has(item.server));
  });
  const values = Object.values(states);
  const ok = values.filter((state) => state === "ok").length;
  const failing = values.filter(failed).length;
  const overall = ok === values.length ? "ok" : failing === values.length
    ? (values.every((state) => state === "trust") ? "trust" : "unreachable") : failing === 0 ? "checking" : "partial";
  if (element.dataset["reach"] !== overall) element.dataset["reach"] = overall;
  text('[data-testid="reach-text"]', overall === "ok" ? message("popupConnected") : overall === "unreachable"
    ? message("serverUnreachable") : overall === "trust" ? message("serverTrustInvalid")
      : overall === "checking" ? message("popupChecking")
        : message("popupSomeConnected", [String(ok), String(values.length)]));
  for (const block of document.querySelectorAll<HTMLElement>("li.dp-server[data-server]")) {
    const state = states[block.dataset["server"] ?? ""] ?? "checking";
    const dot = block.querySelector<HTMLElement>(".dp-server__dot")!;
    if (dot.dataset["reach"] !== state) dot.dataset["reach"] = state;
    breathe(dot, downloading.has(block.dataset["server"] ?? ""));
    awayLabel(block.querySelector<HTMLElement>(".dp-server__unreachable")!, state);
  }
  renderTrust(states);
}

/** Not answering, or answering without proving this browser's secured connection: nothing can be sent to it. */
function failed(state: Reach): boolean {
  return state === "unreachable" || state === "trust";
}

/** A server's short status beside its name: Unreachable, or Not verified (AC-01); hidden otherwise. */
function awayLabel(label: HTMLElement, state: Reach): void {
  label.hidden = !failed(state);
  const said = message(state === "trust" ? "serverTrustInvalid" : "serverUnreachable");
  if (label.textContent !== said) label.textContent = said;
}

// Each server's last look: whether its DownloadPulse no longer holds this browser's trust (AC-01 B2).
const lostNow: Record<string, boolean> = {};
// The connection the popup's notices are about (renderSecure).
let secureFor = "";

/**
 * The connection's own notices (AC-01), from its last look: one that cannot be verified says so
 * and offers Connect again (nothing else about securing it); one whose DownloadPulse no longer
 * holds its trust is offered "Secure connection" again, saying why; else as renderSecure said.
 */
function renderTrust(states: Record<string, Reach>): void {
  const notice = document.querySelector<HTMLElement>('[data-testid="trust-invalid"]');
  if (!notice || !secureFor) return;
  const invalid = states[secureFor] === "trust";
  notice.hidden = !invalid;
  $('[data-testid="secure-offer"]').hidden = invalid || !offerShown;
  $('[data-testid="secure-withheld"]').hidden = invalid || !withheldShown;
  const offer = $('[data-testid="secure-offer-text"]');
  const said = message(lostNow[secureFor] ? "popupSecureLost" : "popupSecureOffer");
  if (offer.textContent !== said) offer.textContent = said;
}

// The last look at each server as drawn (renderReach; the ▾ lists read their own, fresh, to choose).
let shownNow: Record<string, Reach> = {};

/**
 * The servers that are downloading now: answering their last look, with a download moving
 * (``active``, as the toolbar icon follows it). Their status dots breathe, as the icon does.
 */
async function downloadingServers(list: string[], states: Record<string, Reach>): Promise<Set<string>> {
  const answering = list.filter((server) => states[server] === "ok");
  if (!answering.length) return new Set();
  const stored = await chrome.storage.session.get(answering.map((server) => listKeys(server).jobs));
  return new Set(answering.filter((server) =>
    Object.values((stored[listKeys(server).jobs] ?? {}) as Record<string, Job>).some(active)));
}

// The servers downloading at the last look (renderReach): the server blocks drawn after it
// (renderServers) breathe from it too.
let downloadingNow = new Set<string>();

// The breath of a server's dot: the toolbar icon's (2 s, down to 30%). A dot that starts to
// breathe takes its phase from the clock, so a dot drawn anew joins the others in step; a dot
// already breathing is left alone (setting its delay again would move its running breath).
const BREATH_MS = 2000;
function breathe(dot: HTMLElement | null, on: boolean): void {
  if (!dot) return;
  if (!on) {
    delete dot.dataset["active"];
    dot.style.removeProperty("animation-delay");
    return;
  }
  if (dot.dataset["active"] === "true") return;
  dot.dataset["active"] = "true";
  dot.style.animationDelay = `-${Date.now() % BREATH_MS}ms`;
}

// ── more than one server (WS-X1): the expanded list ─────────────────────

let renaming: {server: string; problem: "blank" | "duplicate" | null} | null = null;
let dragging: {server: string; pointer: number; moved: boolean} | null = null;
/** A download's row being dragged by its grab handle (WS2.2), with the order shown when it began. */
let jobDragging: {server: string; id: string; pointer: number; moved: boolean; expected: string[]} | null = null;
// After the list is drawn again: this server's handle (a keyboard move) or rename field gets the focus.
let refocus: {server: string; what: "handle" | "rename" | "pencil" | "star"} | null = null;

function announce(value: string): void {
  const region = $('[data-testid="announce"]');
  region.textContent = "";
  // A fresh text node each time, so the same words are announced again.
  window.setTimeout(() => { region.textContent = value; }, 30);
}

function serverBlock(item: Server, state: Reach, many: boolean): HTMLLIElement {
  const block = document.createElement("li");
  block.className = "dp-server";
  block.dataset["server"] = item.server;
  block.setAttribute("aria-label", item.name);
  // The grab handle stands beside the whole block (EC02): centred on its name and its lines together.
  if (many) {
    const handle = glyphButton("gripVertical", "", "bare", {action: "server-move", server: item.server});
    handle.classList.add("dp-server__handle");
    handle.setAttribute("aria-label", message("serverMoveLabel", [item.name]));
    handle.title = message("serverMoveLabel", [item.name]);
    block.append(handle);
  }
  const body = document.createElement("div");
  body.className = "dp-server__body";
  const top = document.createElement("div");
  top.className = "dp-server__top";
  const dot = span("dp-server__dot", "");
  dot.dataset["reach"] = state;
  dot.setAttribute("aria-hidden", "true");
  breathe(dot, downloadingNow.has(item.server));
  // The light, and the server's icon under it (operator, 2026-12-12), in their own column: the
  // name and its lines start together beside them, never pushed in by the icon.
  body.append(dot);
  const icon = serverIcon(item.server);
  if (icon) body.append(icon);
  if (renaming?.server === item.server) {
    const field = document.createElement("input");
    field.type = "text";
    field.className = "dp-server__field";
    field.maxLength = NAME_MAX;
    field.value = item.name;
    field.spellcheck = false;
    field.autocomplete = "off";
    field.dataset["rename"] = item.server;
    field.dataset["testid"] = "rename";
    field.setAttribute("aria-label", message("serverNameLabel"));
    if (renaming.problem) field.setAttribute("aria-invalid", "true");
    top.append(field);
  } else {
    top.append(span("dp-server__name", item.name));
    const pencil = glyphButton("pencil", "", "bare", {action: "server-rename", server: item.server});
    pencil.classList.add("dp-server__rename");
    pencil.setAttribute("aria-label", message("serverRename", [item.name]));
    pencil.title = message("serverRename", [item.name]);
    top.append(pencil);
  }
  const away = span("dp-server__unreachable", message("serverUnreachable"));
  awayLabel(away, state);
  top.append(away);
  const star = glyphButton("star", item.isDefault ? "serverDefault" : "serverMakeDefault", "bare",
    {action: "server-default", server: item.server});
  star.classList.add("dp-server__star");
  star.setAttribute("aria-pressed", String(item.isDefault));
  top.append(star);
  body.append(top);
  if (renaming?.server === item.server && renaming.problem) {
    const problem = span("dp-server__problem", message(renaming.problem === "blank" ? "serverNameBlank" : "serverNameTaken"));
    problem.setAttribute("role", "alert");
    problem.dataset["testid"] = "rename-problem";
    body.append(problem);
  }
  body.append(span("dp-server__line", serverName(item.server)));
  const who = document.createElement("span");
  who.className = "dp-server__line dp-server__who";
  who.append(span("dp-server__label", message("popupAccount")), " ", span("", item.account), " · ",
    span("dp-server__label", message("popupBrowser")), " ", span("", item.label));
  body.append(who);
  block.append(body);
  return block;
}

/** The expanded list: one block per server, in display order (drawn again unless one is being moved or renamed). */
let serversDrawn = "";

function renderServers(list: readonly Server[], states: Record<string, Reach>, force = false): void {
  const container = $<HTMLUListElement>('[data-testid="servers"]');
  const field = document.activeElement;
  if (dragging) return;
  if (!force && renaming && field instanceof HTMLInputElement && field.dataset["rename"] !== undefined) return;
  // Drawn again only when something it shows changed (the list refreshes every few seconds),
  // and the focus stays on the same control of the same server.
  // A status change alone is not a redraw: renderReach updates the blocks' dots in place (their breath keeps its phase).
  const drawn = JSON.stringify([list, renaming, list.map((item) => looks[item.server] ?? null)]);
  if (drawn === serversDrawn && !refocus) return;
  serversDrawn = drawn;
  const was = (field as HTMLElement | null)?.closest<HTMLElement>("li.dp-server[data-server]");
  if (!refocus && was && container.contains(was)) {
    const what = field?.classList.contains("dp-server__handle") ? "handle" : field?.classList.contains("dp-server__rename") ? "pencil"
      : field?.classList.contains("dp-server__star") ? "star" : null;
    if (what) refocus = {server: was.dataset["server"] ?? "", what};
  }
  container.replaceChildren(...list.map((item) => serverBlock(item, states[item.server] ?? "checking", list.length > 1)));
  if (refocus) {
    const {server, what} = refocus;
    refocus = null;
    const block = container.querySelector<HTMLElement>(`li[data-server="${CSS.escape(server)}"]`);
    const target = block?.querySelector<HTMLElement>(what === "handle" ? ".dp-server__handle" : what === "rename"
      ? ".dp-server__field" : what === "pencil" ? ".dp-server__rename" : ".dp-server__star");
    target?.focus();
    if (target instanceof HTMLInputElement) target.select();
  }
}

async function moveServer(server: string, by: number): Promise<void> {
  const order = await serverOrder();
  const at = order.indexOf(server);
  if (at < 0 || at + by < 0 || at + by >= order.length) return;
  const next = moved(order, server, at + by);
  refocus = {server, what: "handle"};
  await changeConnection({change: "order", order: next});
  await movedSay(server, next);
}

async function movedSay(server: string, order: readonly string[]): Promise<void> {
  const name = (await servers()).find((item) => item.server === server)?.name ?? "";
  announce(message("serverMoved", [name, String(order.indexOf(server) + 1), String(order.length)]));
}

async function commitRename(field: HTMLInputElement): Promise<void> {
  const server = field.dataset["rename"] ?? "";
  if (renaming?.server !== server) return;
  if (committing) return;
  committing = true;
  try {
    const typed = field.value;
    const {problem} = await changeConnection({change: "rename", server, name: typed});
    if (problem) {
      renaming = {server, problem};
      refocus = {server, what: "rename"};
      renderServers(await servers(), shownNow, true);
      const again = document.querySelector<HTMLInputElement>(`[data-rename="${CSS.escape(server)}"]`);
      if (again) again.value = typed;
      return;
    }
    renaming = null;
    refocus = {server, what: "pencil"};
    renderServers(await servers(), shownNow, true);
  } finally {
    committing = false;
  }
}
let committing = false;

// ── the ▾ lists: Quick Add's, Open DownloadPulse's (WS-X1) ─────────────

function closeMenus(focusAnchor = false): void {
  for (const menu of document.querySelectorAll<HTMLElement>("[data-menu]")) {
    if (menu.hidden) continue;
    menu.hidden = true;
    const anchor = document.querySelector<HTMLElement>(`[aria-controls="${menu.id}"]`);
    anchor?.setAttribute("aria-expanded", "false");
    if (focusAnchor) anchor?.focus();
  }
}

/** A list of the servers in display order (a dot, the name, ★ on the default); ``usable`` says which may be chosen. */
async function openMenu(kind: "quick" | "open", anchor: HTMLElement, usable: (state: Reach) => boolean,
                        choose: (server: string) => void): Promise<void> {
  const menu = $(`[data-menu="${kind}"]`);
  if (!menu.hidden) return closeMenus(true);
  closeMenus();
  const list = await servers();
  const {fresh: states, shown} = await reaches(list);
  const downloading = await downloadingServers(list.map((item) => item.server), shown);
  menu.id = `menu-${kind}`;
  anchor.setAttribute("aria-controls", menu.id);
  menu.replaceChildren(...list.map((item) => {
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "dp-menu__item";
    entry.setAttribute("role", "menuitem");
    entry.dataset["server"] = item.server;
    const state = states[item.server] ?? "checking";
    const dot = span("dp-server__dot", "");
    dot.dataset["reach"] = shown[item.server] ?? "checking";
    dot.setAttribute("aria-hidden", "true");
    breathe(dot, downloading.has(item.server));
    entry.append(dot);
    const icon = serverIcon(item.server);
    if (icon) entry.append(icon);
    entry.append(span("dp-menu__name", item.name));
    if (item.isDefault) {
      const star = glyph("star");
      star.classList.add("dp-menu__star");
      entry.append(star);
    }
    if (failed(state)) entry.append(span("dp-menu__away", message(state === "trust" ? "serverTrustInvalid" : "serverUnreachable")));
    if (!usable(state)) entry.setAttribute("aria-disabled", "true");
    entry.addEventListener("click", () => {
      if (entry.getAttribute("aria-disabled") === "true") return;
      closeMenus();
      choose(item.server);
    });
    return entry;
  }));
  menu.hidden = false;
  anchor.setAttribute("aria-expanded", "true");
  (menu.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? menu.querySelector<HTMLElement>('[role="menuitem"]'))?.focus();
}

document.addEventListener("keydown", (event) => {
  const item = (event.target as HTMLElement).closest<HTMLElement>('[role="menuitem"]');
  if (!item) return;
  const items = [...item.parentElement!.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  if (event.key === "Escape") {
    event.preventDefault();
    closeMenus(true);
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    const at = items.indexOf(item);
    items[(at + step + items.length) % items.length]?.focus();
  } else if (event.key === "Home" || event.key === "End") {
    event.preventDefault();
    items[event.key === "Home" ? 0 : items.length - 1]?.focus();
  } else if (event.key === "Tab") {
    closeMenus();
  }
});
document.addEventListener("pointerdown", (event) => {
  const target = event.target as HTMLElement;
  if (!target.closest("[data-menu]") && !target.closest('[aria-haspopup="menu"]')) closeMenus();
});

// ── Sent Downloads (WS-E3) ──────────────────────────────────────────────

const notes = new Map<string, string>();   // a control's declined reason, shown beneath its row
const DECLINED: Record<string, string> = {
  shared_interest: "controlSharedInterest", globally_paused: "controlGloballyPaused",
  paused_independently: "controlPausedElsewhere", already_settled: "controlSettled", not_connected: "sendNotConnected",
};

/** The state's words and DownloadPulse's colour for it (its transfer-status semantics). */
function state(job: Job): {key: string; tone: string} {
  if (job.phase === "completed") return {key: "jobDone", tone: "none"};
  if (job.phase === "failed") return {key: "jobFailed", tone: "failed"};
  if (job.phase === "withdrawn") return {key: "jobRemoved", tone: "none"};
  if (job.reason === "paused") {
    // Stopped, not paused (EC04): DownloadPulse says its Resume starts over (``resume_restarts``) because
    // the progress was discarded -- what its Stop does (job-control.ts). An older DownloadPulse never says
    // so: Paused, as before. Who paused it, as DownloadPulse attributes it (``paused_by``), in parentheses.
    const stopped = job.resume_restarts === true;
    const by = job.paused_by === "client" ? "Here" : job.paused_by === "administrator" ? "Admin" : "Server";
    return {key: `job${stopped ? "Stopped" : "Paused"}${by}`, tone: "paused"};
  }
  // A playlist waiting for its videos to be chosen (B3-3): its row's Choose opens that choice.
  if (job.reason === "selection_required") return {key: "jobChoosing", tone: "queued"};
  // Held at a sign-in DownloadPulse asks for (1.0.16, WS2.1): its row's Sign in opens it.
  if (job.reason === "input_required") return {key: "jobSigningIn", tone: "queued"};
  if (job.actionability === "operator") return {key: "jobNeedsAttention", tone: "queued"};
  if (job.reason === "downloading") return {key: "jobDownloading", tone: "downloading"};
  if (job.phase === "processing") return {key: "jobWorking", tone: "processing"};
  return {key: "jobQueued", tone: "queued"};
}

function percent(job: Job): number | null {
  const value = job.progress?.effective?.percent ?? job.progress?.percent;
  return typeof value === "number" ? Math.max(0, Math.min(100, value)) : null;
}

/** L27, compact: DownloadPulse's estimate as "ETA: H:MM:SS / M:SS", "ETA: ∞" while it has no figure; nothing without one. */
function estimate(job: Job): string {
  if (!job.estimate) return "";
  // The time is isolated left-to-right so a right-to-left language keeps its order.
  if (job.estimate.indeterminate || job.estimate.seconds === null) return message("etaShort", ["⁦∞⁩"]);
  const total = Math.max(0, Math.round(job.estimate.seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = hours ? `${hours}:${pad(minutes)}:${pad(total % 60)}` : `${minutes}:${pad(total % 60)}`;
  return message("etaShort", [`⁦${time}⁩`]);
}

function glyphButton(name: GlyphName, label: string, tone: string, data: Record<string, string>): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = `dp-glyph-btn dp-glyph-btn--${tone}`;
  element.setAttribute("aria-label", message(label));
  element.title = message(label);
  Object.assign(element.dataset, data);
  element.append(glyph(name));
  return element;
}

const CONTROLS: Record<JobControl, {glyph: GlyphName; label: string; tip?: string}> = {
  pause: {glyph: "pause", label: "jobPause"},
  stop: {glyph: "stop", label: "jobStop", tip: "jobStopTooltip"},
  resume: {glyph: "play", label: "jobResume"},
  restart: {glyph: "refresh", label: "jobRestart", tip: "jobRestartTooltip"},
};

/** A row's Pause/Stop/Resume/Restart. Stop asks first (openStop), then sends the pause;
 *  Restart sends the resume. */
function controlButton(control: JobControl, id: string, server: string): HTMLButtonElement {
  const {glyph: name, label, tip} = CONTROLS[control];
  const button = glyphButton(name, label, "blue", {job: id, server, jobAction: control});
  if (tip) button.title = message(tip);
  return button;
}

function span(className: string, value: string): HTMLSpanElement {
  const element = document.createElement("span");
  element.className = className;
  element.textContent = value;
  return element;
}

// ── live figures while the popup is open (1.0.17, EC07) ────────────────

/**
 * Each server's downloading jobs' live figures (background telemetry.ts), by origin then job ID, with
 * the background lifetime (``epoch``) and number (``seq``) of the answer they came from: within one
 * lifetime an older answer never replaces a newer; a new lifetime's (the background restarted) does.
 * Shown over the listing's figures for a job the listing says is downloading; gone with the answer,
 * when the listing's figures are shown again.
 */
const live = new Map<string, {epoch: string; seq: number; jobs: Map<string, Live>}>();
const LIVE_MS = 500;
let liveTimer = 0;
/** The servers with a listed download downloading: each asked on its own (B01), one ask at a time each. */
let liveServers = new Set<string>();
const liveAsking = new Set<string>();

/** The job as shown: the listing's, with its live figures while it is downloading. */
function withLive(job: Job, server: string): Job {
  const figures = job.reason === "downloading" && job.phase === "processing" ? live.get(server)?.jobs.get(job.id) : undefined;
  return figures ? {...job, progress: figures.progress, estimate: figures.estimate,
    bytes_per_second: figures.bytes_per_second ?? null} : job;
}

/** Asked every LIVE_MS while a listed download is downloading (and only then), each such server apart. */
function followLive(entries: Listed[]): void {
  liveServers = new Set(standalone ? [] : entries
    .filter(({job, history}) => !history && job.reason === "downloading" && job.phase === "processing").map(({server}) => server));
  for (const server of [...live.keys()]) if (!liveServers.has(server)) live.delete(server);
  if (liveServers.size && !liveTimer) {
    liveTimer = window.setInterval(() => {
      for (const server of liveServers) if (!liveAsking.has(server)) void askLive(server);
    }, LIVE_MS);
  }
  if (!liveServers.size && liveTimer) {
    clearInterval(liveTimer);
    liveTimer = 0;
  }
}

/** One server's figures: never waits on another server's, nor holds another back. */
async function askLive(server: string): Promise<void> {
  liveAsking.add(server);
  try {
    const answer = await chrome.runtime.sendMessage({type: "dp-live", server}).catch(() => null) as
      {epoch?: unknown; seq?: unknown; jobs?: unknown} | null | undefined;
    if (!liveServers.has(server)) return;
    const held = live.get(server);
    if (!answer || typeof answer.epoch !== "string" || typeof answer.seq !== "number" || !Array.isArray(answer.jobs)) {
      // None now (failed, backing off, or nothing live there): the listing's figures again.
      if (held) {
        live.delete(server);
        await patchLive(server);
      }
      return;
    }
    if (!replacesLive(held, {epoch: answer.epoch, seq: answer.seq})) return;
    live.set(server, {epoch: answer.epoch, seq: answer.seq, jobs: new Map((answer.jobs as Live[]).map((item) => [item.id, item]))});
    await patchLive(server);
  } finally {
    liveAsking.delete(server);
  }
}

/**
 * A row's status line, as listed or as live: the state, DownloadPulse's speed (speed.ts) in a slot
 * as wide as the widest it may show, "—" while it has none, and the estimate. Written into the one
 * element (the list's drawing and each live figure alike, B02): the text alone when the same parts
 * show, the parts anew when one appears or goes (a speed or an estimate becoming known or unknown).
 * The estimate with the dot before it is one piece, which popup.css leaves out, whole, where the row
 * has no room for it: nothing here measures the row.
 */
function statusFigures(status: HTMLElement, job: Job, key: string, locale: string): void {
  const speed = unsettled(job) ? jobSpeedSlot(job, locale) : null;
  const eta = unsettled(job) ? estimate(job) : "";
  const shape = JSON.stringify([key, speed ? [speed.wide, speed.below] : null, Boolean(eta)]);
  if (status.dataset["shape"] === shape) {
    const value = status.querySelector<HTMLElement>(".dp-job__speed-value");
    if (speed && value && value.textContent !== speed.text) value.textContent = speed.text;
    const shown = status.querySelector<HTMLElement>(".dp-job__eta");
    if (eta && shown && shown.textContent !== eta) shown.textContent = eta;
    return;
  }
  const figures = span("dp-job__figures", "");
  figures.append(span("dp-job__status", message(key)));
  if (speed) {
    const slot = document.createElement("span");
    slot.className = "dp-job__speed";
    slot.dataset["wide"] = speed.wide;
    slot.dataset["below"] = speed.below;
    slot.append(span("dp-job__speed-value", speed.text));
    figures.append(" · ", slot);
  }
  status.replaceChildren(figures);
  if (eta) {
    const more = span("dp-job__more", " · ");
    more.append(span("dp-job__eta", eta));
    status.append(more);
  }
  status.dataset["shape"] = shape;
}

/** A row's bar and percent, as listed or as live: a percent, or none (indeterminate) and no width. */
function progressFigures(bar: HTMLElement, fill: HTMLElement, pct: HTMLElement, job: Job, share: Intl.NumberFormat): void {
  const value = percent(job);
  if (value === null) {
    bar.removeAttribute("aria-valuenow");
    fill.style.removeProperty("inline-size");
    if (pct.textContent) pct.textContent = "";
    return;
  }
  if (bar.getAttribute("aria-valuenow") !== String(Math.round(value))) bar.setAttribute("aria-valuenow", String(Math.round(value)));
  if (fill.style.inlineSize !== `${value}%`) fill.style.inlineSize = `${value}%`;
  const said = share.format(Math.round(value) / 100);
  if (pct.textContent !== said) pct.textContent = said;
}

/**
 * One server's figures written into its rows already drawn, in place (no row is drawn again, so the
 * scroll, the focus and a pressed control stay): live where there are live figures, the listing's
 * where there are none (any more).
 */
async function patchLive(server: string): Promise<void> {
  const entries = (await listed()).filter((entry) => entry.server === server);
  const locale = chrome.i18n.getUILanguage();
  const share = new Intl.NumberFormat(locale, {style: "percent", maximumFractionDigits: 0});
  for (const {job: listedJob, history} of entries) {
    if (history || !unsettled(listedJob)) continue;
    const job = withLive(listedJob, server);
    const row = document.querySelector<HTMLElement>(`li[data-job-id="${CSS.escape(job.id)}"][data-server="${CSS.escape(server)}"]`);
    if (!row || row.dataset["phase"] !== job.phase) continue;
    const status = row.querySelector<HTMLElement>(".dp-job__state");
    if (status) statusFigures(status, job, state(job).key, locale);
    const bar = row.querySelector<HTMLElement>(".dp-job__bar");
    const fill = row.querySelector<HTMLElement>(".dp-job__fill");
    const pct = row.querySelector<HTMLElement>('[data-testid="percent"]');
    if (bar && fill && pct) progressFigures(bar, fill, pct, job, share);
  }
}

/** A download in the list, with the server it is on (WS-X1: the list is every server's, merged). */
/** ``history``: a row restored from this server's earlier connection (history.ts): shown, never followed or controlled;
 * ``account``: the account whose history it is (the one its Remove from list or Clear acts on). */
interface Listed { job: Job; server: string; history?: true; correspondence?: string }

/** A restored row as the list draws it: what it last was, with nothing current about it. */
const historyJob = (row: HistoryRow): Job => ({...row, source: {}, reason: null, actionability: "", paused_by: null,
  progress: null, estimate: null});

/** The notes' key: two servers may each have a job of the same ID. */
const noteKey = (server: string, id: string): string => `${server}\n${id}`;

/** Each drawn Remove from list control, with the entry it was drawn for: a restored row leaves exactly
 *  the history it was drawn from (its server and account), whatever is connected by the time it is pressed.
 *  ``drawnList``: every entry the list was drawn with, for Clear (the same binding, list-wide). */
let drawnEntries = new WeakMap<HTMLElement, Listed>();
let drawnList: readonly Listed[] = [];

/**
 * Per server, what its DownloadPulse offers this popup beyond the list, as the list is drawn (its kept
 * session capabilities): a job's sign-in here (``input``), the order of this browser's own downloads in
 * its queue (``order``: the movable ones, first first, as it last said; absent where it offers none, or
 * has said none yet), and whether they can be moved (``move``; not while nothing says it offers that).
 */
interface Offers { input: boolean; move: boolean; order?: string[] }
let offers: Record<string, Offers> = {};

/** ``known``: every server has given its listing, so a list with no entry is an empty one. */
function renderJobs(entries: Listed[], names: Record<string, string> | null, known: boolean): void {
  const list = $<HTMLUListElement>('[data-testid="jobs"]');
  $('[data-testid="list-empty"]').hidden = entries.length > 0 || !known;
  // A control keeps its focus across a refresh.
  const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("[data-job-action]");
  const keep = focused ? [focused.dataset["job"], focused.dataset["jobAction"], focused.dataset["server"]] : null;
  const locale = chrome.i18n.getUILanguage();
  const share = new Intl.NumberFormat(locale, {style: "percent", maximumFractionDigits: 0});
  drawnEntries = new WeakMap();
  drawnList = entries.slice();
  list.replaceChildren(...entries.map((entry) => {
    const {job: listedJob, server, history} = entry;
    const job = history ? listedJob : withLive(listedJob, server);
    // A restored row (history.ts) that had not finished: nothing says what it is now, so it says
    // only that -- never a state, progress or figures as if current. Finished: what it ended as.
    const followed = !history || !unsettled(job);
    const {key, tone} = followed ? state(job) : {key: "jobHistory", tone: "none"};
    const row = document.createElement("li");
    row.className = "dp-job";
    row.dataset["jobId"] = job.id;
    row.dataset["server"] = server;
    row.dataset["phase"] = job.phase;
    row.dataset["tone"] = tone;
    if (history) row.dataset["history"] = "true";
    // One of this browser's downloads its person may place in DownloadPulse's queue (WS2.2): its grab
    // handle beside the whole row, as a server's in the list of servers.
    const movable = !history && unsettled(job) && Boolean(offers[server]?.move && offers[server]?.order?.includes(job.id));
    if (movable) {
      row.classList.add("dp-job--movable");
      const handle = glyphButton("gripVertical", "jobMoveLabel", "bare", {job: job.id, server, jobAction: "move"});
      handle.classList.add("dp-job__handle");
      handle.setAttribute("aria-label", message("jobMoveLabel", [jobName(job)]));
      handle.title = message("jobMoveLabel", [jobName(job)]);
      row.append(handle);
    }
    const title = span("dp-job__name", jobName(job));
    title.title = jobName(job);
    // Two or more servers: each row names the server its download is on.
    let name: HTMLElement = title;
    if (names) {
      name = document.createElement("div");
      name.className = "dp-job__head";
      const tag = span("dp-job__server", names[server] ?? "");
      tag.dataset["testid"] = "job-server";
      name.append(title, tag);
    }
    const line = document.createElement("div");
    line.className = "dp-job__line";
    const status = document.createElement("span");
    status.className = "dp-job__state";
    status.dataset["testid"] = "state";
    // "Downloading · 12.34 MB/s · ETA: 4:12" (statusFigures, the live figures' writer too).
    if (followed) statusFigures(status, job, key, locale);
    else status.replaceChildren(span("dp-job__status", message(key)));
    line.append(status);
    if (job.phase === "completed") {
      // Done, as DownloadPulse shows a finished transfer: the bar full in its completion
      // green, and "Done" in green where the percent was (operator, 2026-11-18).
      const progress = document.createElement("div");
      progress.className = "dp-job__progress";
      const bar = document.createElement("span");
      bar.className = "dp-job__bar";
      bar.setAttribute("role", "progressbar");
      for (const [name_, value] of [["aria-valuemin", "0"], ["aria-valuemax", "100"], ["aria-valuenow", "100"]]) {
        bar.setAttribute(name_!, value!);
      }
      const fill = document.createElement("span");
      fill.className = "dp-job__fill";
      fill.style.inlineSize = "100%";
      bar.append(fill);
      const done = span("dp-job__pct dp-job__done", message(key));
      done.dataset["testid"] = "state";
      progress.append(bar, done);
      row.append(name, progress);
    } else {
      row.append(name, line);
    }
    if (unsettled(job) && !history) {
      const controls = document.createElement("span");
      controls.className = "dp-job__controls";
      // Pause or Resume; Stop and Restart where DownloadPulse says the download starts over
      // (job-control.ts), in Pause's and Resume's own colour, as its Downloads row shows them.
      const control = jobControl(job);
      if (job.reason === "selection_required") {
        controls.append(glyphButton("listChecks", "jobChoose", "blue", {job: job.id, server, jobAction: "choose"}));
      } else if (job.reason === "input_required" && offers[server]?.input) {
        // DownloadPulse's own mark for a transfer that needs input; it opens the sign-in.
        controls.append(glyphButton("triangleAlert", "jobSignIn", "blue", {job: job.id, server, jobAction: "signin"}));
      } else if (control) controls.append(controlButton(control, job.id, server));
      controls.append(glyphButton("trash2", "jobRemove", "danger", {job: job.id, server, jobAction: "remove"}));
      line.append(controls);
      const progress = document.createElement("div");
      progress.className = "dp-job__progress";
      const bar = document.createElement("span");
      bar.className = "dp-job__bar";
      bar.setAttribute("role", "progressbar");
      bar.setAttribute("aria-valuemin", "0");
      bar.setAttribute("aria-valuemax", "100");
      const fill = document.createElement("span");
      fill.className = "dp-job__fill";
      bar.append(fill);
      const pct = span("dp-job__pct", "");
      pct.dataset["testid"] = "percent";
      progressFigures(bar, fill, pct, job, share);
      progress.append(bar, pct);
      row.append(progress);
    }
    if (!unsettled(job) || history) {
      // A finished download (or a restored one) leaves this list alone (as Clear does for all of them): the
      // footer's trash, on the title line, shown while the row is hovered or focused.
      const forget = glyphButton("trash2", "listRemove", "danger", {job: job.id, server, jobAction: "forget"});
      forget.classList.add("dp-job__forget");
      drawnEntries.set(forget, entry);
      row.append(forget);
    }
    const note = notes.get(noteKey(server, job.id));
    if (note) {
      const said = document.createElement("p");
      said.className = "dp-job__note";
      said.textContent = note;
      row.append(said);
    }
    return row;
  }));
  if (keep) {
    list.querySelector<HTMLElement>(`[data-job="${CSS.escape(keep[0] ?? "")}"][data-server="${CSS.escape(keep[2] ?? "")}"]`
      + `[data-job-action="${keep[1]}"]`)?.focus();
  }
}

/** A row's control, sent to that job's own server (WS-X1); ``drawn``: the entry its control was drawn for. */
async function act(id: string, server: string, action: string, drawn?: Listed): Promise<void> {
  if (action === "stop") return openStop(id, server);
  notes.delete(noteKey(server, id));
  if (action === "forget") return forget(id, server, drawn);
  if (action === "choose") {
    // Its window opens over the popup (which then closes); nothing waiting to choose: said on its row.
    const shown = await chrome.runtime.sendMessage({type: "dp-choose-open", id, server}) as {shown?: boolean} | undefined;
    if (!shown?.shown) {
      notes.set(noteKey(server, id), message("chooseGone"));
      await renderList();
    }
    return;
  }
  if (action === "signin") {
    const shown = await chrome.runtime.sendMessage({type: "dp-signin-open", id, server}) as {shown?: boolean} | undefined;
    if (!shown?.shown) {
      notes.set(noteKey(server, id), message("signinGone"));
      await renderList();
    }
    return;
  }
  if (action === "move") return;
  if (action === "restart") action = "resume";
  const request = action === "remove" ? {type: "dp-withdraw", id, server} : {type: "dp-control", id, kind: action, server};
  const answer = await chrome.runtime.sendMessage(request) as {ok: boolean; reason?: string} | undefined;
  if (answer && !answer.ok) notes.set(noteKey(server, id), message(DECLINED[answer.reason ?? ""] ?? "controlFailed"));
  await renderList();
}

/**
 * Clear: the finished entries leave this browser's list (as a browser's own
 * download list clears), and nothing else -- DownloadPulse keeps them. They stay off
 * across browser restarts; one comes back only when active again or sent again (cleared.ts).
 */
const finished = (job: Job): boolean => !unsettled(job);

/** One server's list key (each server's own: server-state.ts). */
const listKeys = (server: string): {jobs: string} => ({jobs: stateKey(server, "jobs")});

/**
 * Every server's downloads, merged (WS-X1), less what the person cleared, with each server's
 * restored history, in the list's order (list-order.ts ``listOrder``) before any queue order.
 */
async function listed(): Promise<Listed[]> {
  const order = await serverOrder();
  const keys = order.flatMap((server) => Object.values(listKeys(server)));
  const stored = keys.length ? await chrome.storage.session.get(keys) : {};
  const cleared = await clearedFor(order);
  const entries: Listed[] = order.flatMap((server) => {
    const jobs = (stored[listKeys(server).jobs] ?? {}) as Record<string, Job>;
    // A playlist sent with Individual transfers: once its videos are chosen, each is a download of
    // its own (listed as such); the playlist's own job acquires nothing and is not listed.
    return Object.values(jobs).filter((job) => !(job.phase === "withdrawn" && job.reason === "handed_off"))
      .filter((job) => !isCleared(cleared[server]!, job, finished(job)))
      .map((job) => ({job, server}));
  });
  // Each server's restored history (history.ts), in the order it was kept; a row its connection
  // lists now is that one, never twice.
  const saved = await connections();
  const restored = await shownHistory(Object.fromEntries(order.filter((server) => saved[server]?.correspondence)
    .map((server) => [server, saved[server]!.correspondence!])));
  const earlier: Listed[] = order.flatMap((server) => {
    const live = new Set(entries.filter((entry) => entry.server === server).map((entry) => entry.job.id));
    return (restored[server] ?? []).filter((row) => !live.has(row.id))
      .map((row) => ({job: historyJob(row), server, history: true as const, correspondence: saved[server]!.correspondence!}));
  });
  return listOrder([...entries, ...earlier], order.length);
}

/**
 * Clear: every server's finished entries leave this browser's list (WS-X1), restored ones included --
 * those as drawn (``drawnList``): each leaves exactly the history it was drawn from, never one found
 * again now (another account may since hold the same download IDs).
 */
async function clearFinished(): Promise<void> {
  const drawn = drawnList;
  const live = (await listed()).filter((entry) => !entry.history && finished(entry.job));
  if (live.length) await markCleared(live.map(({job, server}) => ({server, id: job.id, cursor: job.cursor})));
  const restored = drawn.filter((entry) => entry.history && finished(entry.job));
  for (const owner of new Set(restored.map((entry) => `${entry.server}\n${entry.correspondence}`))) {
    const rows = restored.filter((entry) => `${entry.server}\n${entry.correspondence}` === owner);
    await dropRestored(rows[0]!.server, rows[0]!.correspondence!, rows.map((entry) => entry.job.id));
  }
}

/**
 * Restored rows leave the list for good: written by the background (``dp-history-drop``), from
 * exactly the history they were shown from (``server`` and ``correspondence``), whatever is connected by then.
 */
async function dropRestored(server: string, correspondence: string, ids: string[]): Promise<void> {
  await chrome.runtime.sendMessage({type: "dp-history-drop", server, correspondence, ids}).catch(() => undefined);
}

/** One finished entry leaves this browser's list, as Clear does for all of them. */
async function forget(id: string, server: string, drawn?: Listed): Promise<void> {
  if (drawn?.history) {
    // A restored row may always leave (nothing follows it any more): from the history it was drawn
    // from, never one found again now (another account may since hold the same download ID).
    await dropRestored(drawn.server, drawn.correspondence!, [id]);
  } else {
    // A live one once finished; a restored row is only ever removed as drawn (above).
    const entry = (await listed()).find((item) => item.job.id === id && item.server === server);
    if (!entry || entry.history || !finished(entry.job)) return;
    await markCleared([{server, id, cursor: entry.job.cursor}]);
  }
  // The focus moves on to the list's next entry, or to the footer's Clear.
  const rows = [...document.querySelectorAll<HTMLElement>("li[data-job-id]")];
  const next = rows[rows.findIndex((item) => item.dataset["jobId"] === id && item.dataset["server"] === server) + 1];
  await renderList();
  const target = next ? document.querySelector<HTMLElement>(`li[data-job-id="${CSS.escape(next.dataset["jobId"] ?? "")}"]`
    + `[data-server="${CSS.escape(next.dataset["server"] ?? "")}"] button`) : null;
  (target ?? $<HTMLElement>('[data-testid="clear-list"]')).focus();
}

/** Each server's movable downloads in DownloadPulse's queue order, as it last said (list-order.ts ``queuePlaced``). */
const inQueueOrder = (entries: Listed[]): Listed[] =>
  queuePlaced(entries, Object.fromEntries(Object.entries(offers).map(([server, offer]) => [server, offer.order])));

/** What each server offers and the queue order it last gave, as this browser session holds them: nothing is asked. */
async function heldOffers(order: readonly string[]): Promise<Record<string, Offers>> {
  const keys = order.map((server) => stateKey(server, "queueShown"));
  const shown = keys.length ? await chrome.storage.session.get(keys) : {};
  const next: Record<string, Offers> = {};
  for (const server of order) {
    const kept = await keptCapabilities(server);
    const last = shown[stateKey(server, "queueShown")] as string[] | undefined;
    next[server] = {input: kept?.input === true, move: kept?.queueOrder === true,
      ...(last && kept?.queueOrder !== false ? {order: last} : {})};
  }
  return next;
}

/** The servers whose queue order is being asked for now: one request each at a time. */
const asking = new Set<string>();

/**
 * Ask every server that offers it for its queue order now, each on its own, so one that is slow holds up
 * no other. Never waited for by a drawing: an order that changed is kept by the background
 * (queue.ts, ``queueShown``) and drawn from there; one that could not be read leaves the list as it is.
 */
async function askQueues(): Promise<void> {
  for (const server of await serverOrder()) {
    if (asking.has(server) || !(await keptCapabilities(server))?.queueOrder) continue;
    asking.add(server);
    void chrome.runtime.sendMessage({type: "dp-queue-get", server}).catch(() => undefined)
      .finally(() => asking.delete(server));
  }
}

/**
 * Move ``id`` to the place ``order`` gives it among its server's movable downloads: DownloadPulse
 * takes it only if that order is still the one it had (``expected``); either way the list shows its
 * order now, and the move is announced -- or, refused, that the order changed meanwhile.
 */
async function moveJob(server: string, id: string, order: string[], expected: string[]): Promise<void> {
  const answer = await chrome.runtime.sendMessage({type: "dp-queue-move", server, order, expected})
    .catch(() => undefined) as {jobs?: string[] | null} | undefined;
  // Taken: the order it answered with is kept already (queue.ts). Refused, or not answered: the list goes
  // back to the order it had, and the one there is now is asked for.
  const now = answer?.jobs;
  await renderList();
  if (!now) void chrome.runtime.sendMessage({type: "dp-queue-get", server}).catch(() => undefined);
  document.querySelector<HTMLElement>(`.dp-job__handle[data-job="${CSS.escape(id)}"][data-server="${CSS.escape(server)}"]`)?.focus();
  const shown = offers[server]?.order ?? [];
  const row = document.querySelector<HTMLElement>(`li.dp-job[data-job-id="${CSS.escape(id)}"][data-server="${CSS.escape(server)}"]`);
  const name = row?.querySelector(".dp-job__name")?.textContent ?? "";
  announce(now ? message("jobMoved", [name, String(shown.indexOf(id) + 1), String(shown.length)]) : message("jobMoveRefused"));
}

let drawings = 0;
let drawing: Promise<void> = Promise.resolve();
/** The list changed while a row of it was held by its handle: drawn once that is let go. */
let drawWhenDropped = false;

/** Draw the list from what this browser session holds. Of drawings that overlap, only the last begun draws. */
function renderList(): Promise<void> {
  drawing = drawList(++drawings);
  return drawing;
}

async function drawList(turn: number): Promise<void> {
  const [found, list, order] = [await listed(), await servers(), await serverOrder()];
  const [held, keys] = [await heldOffers(order), order.map((server) => stateKey(server, "jobs"))];
  const listings = keys.length ? await chrome.storage.session.get(keys) : {};
  if (turn !== drawings) return drawing;
  if (jobDragging) { drawWhenDropped = true; return; }
  offers = held;
  const entries = inQueueOrder(found);
  renderJobs(entries, list.length > 1 ? Object.fromEntries(list.map((item) => [item.server, item.name])) : null,
    keys.every((key) => key in listings));
  followLive(entries);
  // Nothing finished to clear: the control stays in its place, disabled.
  $<HTMLButtonElement>('[data-testid="clear-list"]').disabled = !entries.some((entry) => finished(entry.job));
}

/** Opened from a notification: show that download (once). */
async function focusNotified(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const stored = await chrome.storage.session.get(["focusJob", "focusServer"]);
  const id = params.get("job") || stored["focusJob"] as string | undefined;
  const server = params.get("server") || stored["focusServer"] as string | undefined;
  if (!id) return;
  const row = document.querySelector<HTMLElement>(`li[data-job-id="${CSS.escape(id)}"]`
    + (server ? `[data-server="${CSS.escape(server)}"]` : ""));
  if (!row) return;
  if (stored["focusJob"]) await chrome.storage.session.remove(["focusJob", "focusServer"]);
  row.classList.add("dp-job--focus");
  row.scrollIntoView({block: "nearest"});
}

// ── browser downloads (1.0.2) ───────────────────────────────────────────

const CAPTURE_OFFER = "captureOffer";
const DOWNLOADS: chrome.permissions.Permissions = {permissions: ["downloads"]};

/** Whether the setup offer is waiting (set by pairing.ts when a connection is first made). */
async function captureOffered(): Promise<boolean> {
  return Boolean((await chrome.storage.local.get(CAPTURE_OFFER))[CAPTURE_OFFER]);
}

/**
 * Whether this browser has no downloads an extension may take (Firefox for Android): it does
 * not know the "downloads" permission at all, so asking whether it is granted fails.
 */
function captureUnavailable(): Promise<boolean> {
  return chrome.permissions.contains(DOWNLOADS).then(() => false, () => true);
}

/** Said where the switch would be: this browser keeps its downloads. */
function sayUnavailable(): void {
  const note = $('[data-testid="capture-note"]');
  note.textContent = message("optionsDownloadsUnavailable");
  note.hidden = false;
}

/** Every switch for it shows what is stored (and whether the browser still allows it). */
async function renderCapture(chosen?: Settings): Promise<void> {
  const current = chosen ?? await settings();
  const unavailable = await captureUnavailable();
  const allowed = !unavailable && await chrome.permissions.contains(DOWNLOADS).catch(() => false);
  for (const input of document.querySelectorAll<HTMLInputElement>("[data-capture-switch]")) {
    input.checked = current.capture && allowed;
    input.disabled = false;
    input.closest("label")!.hidden = unavailable;
  }
  $('[data-testid="capture-hint"]').hidden = unavailable;
  if (unavailable) sayUnavailable();
  const min = $<HTMLInputElement>("[data-capture-min]");
  const types = $<HTMLInputElement>("[data-capture-types]");
  if (document.activeElement !== min) min.value = String(current.captureMinMB);
  if (document.activeElement !== types) types.value = current.captureSkipTypes.join(", ");
  min.disabled = types.disabled = false;
  $('[data-testid="capture-options"]').hidden = !(current.capture && allowed);
}

/**
 * Turn it on or off from a click (the browser asks for the "downloads" permission only from the
 * person's own gesture, so the request is the first thing done). Off gives the permission back.
 * Answers whether it is now on.
 */
function setCapture(on: boolean, note: HTMLElement | null): Promise<boolean> {
  // Off: saved first, so the downloads held for DownloadPulse resume (capture.ts) while the
  // permission to resume them is still there; then it is given back.
  const asked = on ? chrome.permissions.request(DOWNLOADS)
    : saveSettings({capture: false}).then(() => chrome.runtime.sendMessage({type: "dp-settle-held"}))
      .then(() => chrome.permissions.remove(DOWNLOADS)).then(() => false);
  settingsEdits += 1;
  return asked.catch(() => false).then(async (answer) => {
    // Granted where the browser has no downloads list an extension can pause: the background,
    // which would hold them, says so (and gives the permission back, capture.ts).
    const unusable = on && answer && !(await chrome.runtime.sendMessage({type: "dp-capture-usable"})
      .then((usable: unknown) => usable === true, () => false));
    const granted = answer && !unusable;
    const now = on && granted;
    if (note) {
      note.hidden = !(on && !granted);
      if (on && !granted) note.textContent = message(unusable ? "optionsDownloadsUnavailable" : "optionsDownloadsDenied");
    }
    await saveSettings({capture: now, captureAsked: true});
    await chrome.storage.local.remove(CAPTURE_OFFER);
    await renderCapture();
    return now;
  });
}

// ── settings (WS-E4), a view of the dropdown ────────────────────────────

/** This tab's site, with the download buttons on or off there. */
async function renderSiteSwitch(offSites: string[]): Promise<void> {
  const label = $('[data-testid="site-switch"]');
  const [tab] = standalone ? [] : await chrome.tabs.query({active: true, currentWindow: true});
  const site = /^https?:/.test(tab?.url ?? "") ? siteOf(tab!.url!) : "";
  label.hidden = !site;
  if (!site) return;
  label.dataset["site"] = site;
  text('[data-testid="site-text"]', message("popupSiteOn", [site]));
  const switchInput = $<HTMLInputElement>('[data-testid="site-on"]');
  switchInput.checked = !isOffSite(tab!.url!, offSites);
  switchInput.disabled = false;
}

// The settings' own edits so far: a render whose read began before the latest one
// never puts the earlier state back (the edit's own save redraws it).
let settingsEdits = 0;

/** Settings, two or more servers (WS-X1): a block per server, titled with its name, its trash icon at the end. */
function settingsBlock(item: Server): HTMLLIElement {
  const block = document.createElement("li");
  block.className = "dp-settings__server";
  block.dataset["server"] = item.server;
  const title = document.createElement("p");
  title.className = "dp-settings__server-title";
  title.append(...namedServer(item.server, item.name));
  if (item.isDefault) {
    const star = glyph("star");
    star.classList.add("dp-settings__star");
    const marker = span("dp-settings__default", "");
    marker.setAttribute("role", "img");
    marker.setAttribute("aria-label", message("serverDefault"));
    marker.title = message("serverDefault");
    marker.append(star);
    title.append(" ", marker);
  }
  const facts = document.createElement("dl");
  facts.className = "dp-facts";
  for (const [label, value] of [["popupServer", serverName(item.server)], ["popupAccount", item.account], ["popupBrowser", item.label]]) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    term.textContent = message(label!);
    const detail = document.createElement("dd");
    detail.textContent = value!;
    detail.title = value!;        // one line, cut with an ellipsis (1.0.14): the whole value on hover
    row.append(term, detail);
    facts.append(row);
  }
  const trash = glyphButton("trash2", "", "danger", {action: "disconnect", server: item.server});
  trash.classList.add("dp-settings__trash");
  trash.setAttribute("aria-label", message("disconnectServer", [item.name]));
  trash.title = message("disconnectServer", [item.name]);
  block.append(title, facts, trash);
  return block;
}

let settingsDrawn = "";

async function renderSettings(): Promise<void> {
  const list = await servers();
  const connected = list[0] ?? null;
  const many = list.length > 1;
  $("[data-connection='connected']").hidden = !connected || many;
  $("[data-connection='multi']").hidden = !many;
  $("[data-connection='disconnected']").hidden = Boolean(connected);
  text("#connection-title", message(many ? "optionsConnections" : "optionsConnection"));
  if (connected && !many) {
    fact('[data-testid="settings-server"]', serverName(connected.server));
    fact('[data-testid="settings-account"]', connected.account);
    fact('[data-testid="settings-label"]', connected.label);
    $("[data-connection='connected'] [data-action='disconnect']").dataset["server"] = connected.server;
  }
  // Not drawn again while the dialog is open: its return target stays in place.
  if (many && !$<HTMLDialogElement>("dialog.dp-dialog").open) {
    const drawn = JSON.stringify([list, list.map((item) => looks[item.server] ?? null)]);
    if (drawn !== settingsDrawn) {
      settingsDrawn = drawn;
      const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".dp-settings__trash")?.dataset["server"];
      $('[data-testid="settings-servers"]').replaceChildren(...list.map(settingsBlock));
      if (focused) document.querySelector<HTMLElement>(`.dp-settings__trash[data-server="${CSS.escape(focused)}"]`)?.focus();
    }
  } else if (!many) {
    settingsDrawn = "";
  }
  const edits = settingsEdits;
  const chosen = await settings();
  if (edits !== settingsEdits) return;
  // The switches are disabled in the markup until they show what is stored: nothing
  // can be switched while it still shows a state that is not the person's.
  for (const input of document.querySelectorAll<HTMLInputElement>("[data-setting]")) {
    input.checked = Boolean(chosen[input.dataset["setting"] as "inPage" | "hover" | "video" | "videoCookies"]);
    input.disabled = false;
  }
  // Off, what the master switch governs is not shown at all.
  $('[data-testid="in-page-options"]').hidden = !chosen.inPage;
  await renderNotify(list);
  $('[data-testid="off-sites"]').replaceChildren(...chosen.offSites.map((site) => {
    const item = document.createElement("li");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "dp-btn dp-btn--sm";
    remove.textContent = message("optionsRemoveSite");
    remove.dataset["removeSite"] = site;
    item.append(span("", site), remove);
    return item;
  }));
  await renderSiteSwitch(chosen.offSites);
  await renderCapture(chosen);
}

// ── each server's browser notifications (1.0.17, EC09) ─────────────────

const NOTIFY_LABELS: Record<NotifyKind, string> = {
  completed: "optionsNotifyCompleted", failed: "optionsNotifyFailed", attention: "optionsNotifyAttention"};

/** One server's card: its icon and name, as Connections names it, and its three switches beneath. */
function notifyBlock(item: Server, chosen: Notify): HTMLLIElement {
  const block = document.createElement("li");
  block.className = "dp-notify";
  block.dataset["server"] = item.server;
  const title = document.createElement("p");
  title.className = "dp-settings__server-title";
  title.id = `notify-${item.id}`;
  title.append(...namedServer(item.server, item.name));
  const options = document.createElement("div");
  options.className = "dp-notify__options";
  options.setAttribute("role", "group");
  options.setAttribute("aria-labelledby", title.id);
  for (const kind of NOTIFY_KINDS) {
    const label = document.createElement("label");
    label.className = "dp-check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = chosen[kind];
    input.dataset["notify"] = kind;
    input.dataset["server"] = item.server;
    label.append(input, " ", span("", message(NOTIFY_LABELS[kind])));
    options.append(label);
  }
  block.append(title, options);
  return block;
}

let notifyDrawn = "";

/** The Notifications section: a card per connected server, in display order (none connected: no section). */
async function renderNotify(list: readonly Server[]): Promise<void> {
  const chosen = await everyNotify();
  const container = $('[data-testid="notify-servers"]');
  // Not connected: no server to notify about, so no section (Connection says why, once).
  container.closest("section")!.hidden = list.length === 0;
  const drawn = JSON.stringify([list.map((item) => [item.server, item.name, item.id]), chosen,
    list.map((item) => looks[item.server] ?? null)]);
  if (drawn === notifyDrawn) return;
  notifyDrawn = drawn;
  // The same switch keeps the focus across a redraw.
  const focused = document.activeElement as HTMLElement | null;
  const keep = focused?.dataset["notify"] && focused.dataset["server"] ? [focused.dataset["server"], focused.dataset["notify"]] : null;
  container.replaceChildren(...list.map((item) => notifyBlock(item, chosen[item.server]!)));
  if (keep) container.querySelector<HTMLElement>(`[data-server="${CSS.escape(keep[0]!)}"][data-notify="${keep[1]}"]`)?.focus();
}

function note(said: string): void {
  const element = $('[data-testid="connection-note"]');
  element.textContent = said;
  element.hidden = false;
}

// ── Disconnect (WS-X1): the confirmation dialog, for every server ──────

let dialogFor: {server: string; name: string; next: string | null; from: HTMLElement | null; index: number} | null = null;
/** Stop's confirmation (1.0.12): the same dialog, for one download, in DownloadPulse's words. */
let stopFor: {id: string; server: string} | null = null;

/** Stop: DownloadPulse's destructive confirmation first -- Cancel (or Esc) changes nothing. */
function openStop(id: string, server: string): void {
  dialogFor = null;
  stopFor = {id, server};
  const dialog = $<HTMLDialogElement>("dialog.dp-dialog");
  dialog.dataset["step"] = "stop";
  text('[data-testid="dialog-title"]', message("dialogStopTitle"));
  text('[data-testid="dialog-account"]', message("dialogStopMessage"));
  $('[data-testid="dialog-after"]').hidden = true;
  $('[data-testid="dialog-default"]').hidden = true;
  const cancel = $<HTMLButtonElement>('[data-testid="dialog-cancel"]');
  const go = $<HTMLButtonElement>('[data-testid="dialog-confirm"]');
  cancel.disabled = go.disabled = false;
  go.textContent = message("dialogStopConfirm");
  if (!dialog.open) dialog.showModal();
  cancel.focus();
}

/** Stop confirmed: the ordinary pause, as DownloadPulse's own Stop sends. */
function confirmStop(): void {
  const target = stopFor;
  $<HTMLDialogElement>("dialog.dp-dialog").close();
  if (target) void act(target.id, target.server, "pause");
}

function dialogStep(step: "confirm" | "busy" | "unreachable"): void {
  const dialog = $<HTMLDialogElement>("dialog.dp-dialog");
  dialog.dataset["step"] = step;
  const cancel = $<HTMLButtonElement>('[data-testid="dialog-cancel"]');
  const go = $<HTMLButtonElement>('[data-testid="dialog-confirm"]');
  cancel.disabled = go.disabled = step === "busy";
  go.textContent = message(step === "busy" ? "dialogDisconnecting" : step === "unreachable" ? "dialogRemoveAnyway" : "optionsDisconnect");
}

async function openDisconnect(server: string, from: HTMLElement | null): Promise<void> {
  const list = await servers();
  const target = list.find((item) => item.server === server);
  if (!target) return;
  const many = list.length > 1;
  // One server: it has no name of its own on any screen, so it is DownloadPulse.
  const name = many ? target.name : message("extName");
  const nextServer = many && target.isDefault ? successor(list.map((item) => item.server), server) : null;
  const next = list.find((item) => item.server === nextServer)?.name ?? null;
  stopFor = null;
  dialogFor = {server, name, next, from, index: list.indexOf(target)};
  $('[data-testid="dialog-after"]').hidden = false;
  fillDialog("confirm", target);
  dialogStep("confirm");
  const dialog = $<HTMLDialogElement>("dialog.dp-dialog");
  if (!dialog.open) dialog.showModal();
  $<HTMLButtonElement>('[data-testid="dialog-cancel"]').focus();
}

function fillDialog(step: "confirm" | "unreachable", target: Server): void {
  if (!dialogFor) return;
  const {name, next} = dialogFor;
  const address = new URL(target.server).host;
  text('[data-testid="dialog-title"]', message(step === "confirm" ? "dialogDisconnectTitle" : "dialogUnreachableTitle", [name]));
  text('[data-testid="dialog-account"]', message(step === "confirm" ? "dialogDisconnectAccount" : "dialogUnreachableAccount",
    [target.account, address]));
  text('[data-testid="dialog-after"]', message(step === "confirm" ? "dialogDisconnectAfter" : "dialogUnreachableAnyway", [name]));
  const notice = $('[data-testid="dialog-default"]');
  notice.hidden = !next;
  notice.textContent = next ? message("dialogDefaultNote", [name, next]) : "";
}

/** The dialog's red button: Disconnect (revoke, then forget), or Remove anyway (forget here only). */
async function confirmDisconnect(): Promise<void> {
  const dialog = $<HTMLDialogElement>("dialog.dp-dialog");
  if (!dialogFor) return dialog.close();
  const {server, name, next} = dialogFor;
  const force = dialog.dataset["step"] === "unreachable";
  dialogStep("busy");
  const answer = await chrome.runtime.sendMessage({type: "dp-disconnect", server, force})
    .catch(() => undefined) as {result?: string} | undefined;
  if (answer?.result === "unreachable") {
    // Nothing has been removed: the person chooses.
    const target = (await servers()).find((item) => item.server === server);
    if (!target) return dialog.close();
    fillDialog("unreachable", target);
    dialogStep("unreachable");
    $<HTMLButtonElement>('[data-testid="dialog-cancel"]').focus();
    return;
  }
  const left = (await servers()).length;
  if (answer?.result === "none") {
    // Already gone from this browser (removed elsewhere meanwhile): nothing to say about it.
    dialog.close();
    await render();
    returnFocus();
    return;
  }
  const said = answer?.result === "revoked"
    ? message(left > 0 ? "noteDisconnectedFrom" : "optionsDisconnected", [name])
    : message("noteRemovedLocally", [name]);
  dialog.close();
  note(next ? `${said} ${message("noteNewDefault", [next])}` : said);
  // In the dropdown, nothing is left to set without a connection: back to the screen that
  // connects (operator, 2026-11-22). The standalone settings page stays, saying so.
  if (!standalone && left === 0) {
    view = "main";
    await render();
  } else {
    await render();
  }
  returnFocus();
}

/** When the dialog closes: back on the trash icon, or the next block's if that server was removed. */
function returnFocus(): void {
  if (stopFor) {
    // Back on the row's control (Pause once confirmed, Stop if not), redrawn or not.
    const {id, server} = stopFor;
    stopFor = null;
    document.querySelector<HTMLElement>(`[data-job="${CSS.escape(id)}"][data-server="${CSS.escape(server)}"]`
      + ':is([data-job-action="stop"], [data-job-action="pause"], [data-job-action="resume"], [data-job-action="restart"])')
      ?.focus();
    return;
  }
  if (!dialogFor) return;
  const {server, from, index} = dialogFor;
  dialogFor = null;
  if (from?.isConnected && (from.dataset["server"] ?? server) === server && from.offsetParent) return from.focus();
  const trashes = [...document.querySelectorAll<HTMLElement>('[data-view="settings"] [data-action="disconnect"]')]
    .filter((button) => button.offsetParent);
  (trashes.find((button) => button.dataset["server"] === server) ?? trashes[index] ?? trashes.at(-1))?.focus();
}

// ── the whole dropdown ──────────────────────────────────────────────────

/** The default server's connection (the one the held-connection screens settle). */
async function defaultConnection(): Promise<Awaited<ReturnType<typeof connection>>> {
  const server = await defaultServer();
  return server ? connection(server) : null;
}

async function render(): Promise<void> {
  looks = await serverAppearances();
  for (const held of Object.values(await connections())) {
    if ((await connectionState(held)) !== "insecure") continue;
    // Plain HTTP across the internet: never usable. Settled first on every redraw, by the background
    // (``forgetInsecure``): it records the refusal and forgets the connection, also when this popup closes meanwhile.
    await changeConnection({change: "forget-insecure", server: held.server}).catch(() => undefined);
  }
  const connected = await defaultConnection();
  // Rows go with their connection, also from the list no screen shows now: the next one never opens on them.
  if (!connected) await renderList();
  const list = await servers();
  const pending = await pairing();
  // Adding a server (WS-X1): the pairing screens offer a way back to the main view.
  for (const button of document.querySelectorAll<HTMLElement>("[data-adding]")) button.hidden = list.length === 0;
  const pairingInProgress = pending?.state === "waiting" || pending?.state === "comparing" || pending?.state === "confirming";
  if (screen && !connected && !pairingInProgress && pending?.state !== "probing") {
    show(screen);
    if (view === "settings") await renderSettings();
    return;
  }
  if (pending?.state === "waiting" || pending?.state === "comparing" || pending?.state === "confirming") {
    show("waiting");
    // An older DownloadPulse's pairing: its code, approved in the tab it opened. A secure one (AC-01):
    // the numbers, compared with DownloadPulse's window; Codes match, then approve there.
    const secure = pending.state !== "waiting";
    const said = (selector: string, key: string): void => {
      const element = $(selector);
      element.dataset["i18n"] = key;
      element.textContent = message(key);
    };
    said('[data-testid="waiting-status"]', pending.state === "waiting" ? "popupWaiting"
      : pending.state === "comparing" ? "popupCompareNumbers" : "popupApproveInWindow");
    said('[data-testid="code-label"]', secure ? "popupNumbers" : "popupCode");
    said('[data-testid="code-hint"]', secure ? "popupNumbersHint" : "popupCodeHint");
    text('[data-testid="code"]', pending.state === "waiting" ? pending.userCode : pending.numbers.join("  "));
    $('[data-testid="codes-match"]').hidden = pending.state !== "comparing";
  } else if (pending?.state === "failed") {
    show("failed");
    text('[data-testid="failure"]', message(FAILURE_KEYS[pending.failure]));
  } else if (pending) {
    show(pending.state);
    if (pending.state === "not_found") renderNotFound(list);
  } else if (connected && (await connectionState(connected)) !== "ok") {
    // A saved connection the gate holds (connection.ts): the screen that settles it, sending nothing.
    // (An insecure one was settled at the top of render.)
    const state = await connectionState(connected);
    if (state === "plain-http") showInsecure(connected.server);
    show(state === "consent" ? "disclosure" : "insecure");
  } else if (connected && await captureOffered() && !(await captureUnavailable())) {
    // Just connected: whether browser downloads go to DownloadPulse, asked once.
    show("capture-offer");
  } else if (connected) {
    // The status is drawn before the view shows (1.0.14): opening the popup never flashes the
    // markup's "checking" over a status already known.
    await renderReach();
    show("connected");
    await renderCapture();
    text('[data-testid="server"]', serverName(connected.server));
    text('[data-testid="account"]', connected.account);
    text('[data-testid="label"]', connected.label);
    await renderSecure(connected.server);
    renderMany(list);
    await renderReach();
    renderServers(list, shownNow);
    await renderList();
    void askQueues();
    await focusNotified();
  } else {
    show("disconnected");
  }
  if (view === "settings") await renderSettings();
}

/**
 * DownloadPulse on this computer (AC-01): a connection it can secure and that is not secured yet
 * (or no longer, after a restore there) is offered "Secure connection" -- here, never as a prompt
 * (D-T3); one it cannot secure says that sign-ins and cookies are not sent to it (D-T2, D-T8).
 */
async function renderSecure(server: string): Promise<void> {
  secureFor = server;
  const kept = isLocal(server) ? await keptCapabilities(server) : null;
  offerShown = Boolean(kept?.trust && !kept.secured);
  withheldShown = Boolean(kept && !kept.trust);
  $('[data-testid="secure-offer"]').hidden = !offerShown;
  $('[data-testid="secure-withheld"]').hidden = !withheldShown;
}

// What renderSecure last showed, restored once a connection that could not be verified is again (review F-7).
let offerShown = false;
let withheldShown = false;

/**
 * Nothing new on this computer. Discovery skips this computer's DownloadPulse once it is
 * connected (pairing.ts connectLocal), so with it saved that is the reason: it is named, and
 * "Check again" (which would skip it again) is not offered; the server address stays.
 */
function renderNotFound(list: readonly Server[]): void {
  // The same test as discovery's skip: a saved loopback connection on a port it looks at.
  const ports = LOCAL_ORIGINS.map((origin) => new URL(origin).port);
  const local = list.find((item) => isLocal(item.server) && ports.includes(new URL(item.server).port));
  $('[data-testid="not-found"]').hidden = !!local;
  $('[data-testid="check-again"]').hidden = !!local;
  const named = $('[data-testid="local-connected"]');
  named.hidden = !local;
  named.textContent = local ? message("popupLocalAlreadyConnected", [local.name]) : "";
}

async function connectRemote(form: HTMLFormElement): Promise<void> {
  const typed = String(new FormData(form).get("server") ?? "");
  const target = await effectiveAddress(typed);
  if (!target) return setPairing({state: "failed", failure: "unreachable"});
  if (target.transport === "public-http") return setPairing({state: "failed", failure: "insecure_refused"});
  if (target.transport === "lan-http") {
    // Plain HTTP on a private network: only after the person has read what that means.
    showInsecure(target.origin);
    screen = "insecure";
    return render();
  }
  return connectTo(target.origin, typed, false);
}

/** ``address``: as the person typed it (the background reads whether a scheme was given). */
async function connectTo(origin: string, address: string, insecure: boolean): Promise<void> {
  // Access to exactly that server, asked now, on this click (L20).
  const granted = await chrome.permissions.request({origins: [origin + "/*"]});
  if (!granted) return setPairing({state: "failed", failure: "permission"});
  await chrome.runtime.sendMessage({type: "connect-remote", address, insecure});
}

/** The plain-HTTP warning for ``origin`` (its address in the literal colour). */
function showInsecure(origin: string): void {
  insecureTarget = origin;
  const hint = $('[data-testid="insecure-text"]');
  const parts = message("insecureText", ["\u0001"]).split("\u0001");
  hint.replaceChildren(document.createTextNode(parts[0] ?? ""), span("dp-literal", origin), document.createTextNode(parts[1] ?? ""));
  // Tailscale's range is also carrier-grade NAT's: said, so the person knows which one this is.
  $('[data-testid="insecure-shared-range"]').hidden = !isSharedAddressRange(new URL(origin).hostname);
}

/**
 * What changes with two or more servers (WS-X1), on the main view: the details become the
 * server list, Add gets its ▾, the capture switch names the default, Open lists the servers.
 * [+] is there with any number, disabled at the cap.
 */
function renderMany(list: readonly Server[]): void {
  const many = list.length > 1;
  const add = $<HTMLButtonElement>('[data-testid="add-server"]');
  const full = list.length >= MAX_SERVERS;
  add.setAttribute("aria-disabled", String(full));
  add.setAttribute("aria-label", message(full ? "addServerLimit" : "addServer"));
  add.title = message(full ? "addServerLimit" : "addServer");
  const toggle = $<HTMLElement>("[data-action='details']");
  toggle.setAttribute("aria-controls", many ? "servers" : "facts");
  const open = toggle.getAttribute("aria-expanded") === "true";
  $("#facts").hidden = many || !open;
  $("#servers").hidden = !many || !open;
  $('[data-testid="quick-more"]').hidden = !many;
  $("form[data-action='quick-add']").classList.toggle("dp-quick__form--split", many);
  const chosen = list.find((item) => item.isDefault);
  // With two or more servers, the default one they go to is named on a line of its own, centred
  // under the sentence (1.0.10): one long line wrapped and pushed the switch off centre.
  text('[data-testid="capture-main-label"]', message("captureToggle"));
  const server = $('[data-testid="capture-main-server"]');
  server.textContent = many && chosen ? `(${chosen.name})` : "";
  server.hidden = !(many && chosen);
  const openButton = $('[data-testid="open-server"]');
  // One server: the button carries its icon (EC06). Two or more: the button carries none, and
  // the ▾ list names each by its own icon (operator, 2026-12-12, B3-1).
  const opened = chosen && !many ? serverIcon(chosen.server) : null;
  const slot = $('[data-testid="open-icon"]');
  slot.replaceChildren(...(opened ? [opened] : []));
  slot.hidden = !opened;
  $(".dp-foot__more").hidden = !many;
  if (many) {
    openButton.setAttribute("aria-haspopup", "menu");
    openButton.setAttribute("aria-expanded", String(!$('[data-menu="open"]').hidden));
    openButton.title = message("openChoose");
  } else {
    openButton.removeAttribute("aria-haspopup");
    openButton.removeAttribute("aria-expanded");
    openButton.removeAttribute("title");
  }
  if (!many) closeMenus();
}

/** Connecting begins with the disclosure until the person has agreed to it. */
async function startConnecting(): Promise<void> {
  if (await consented()) {
    await chrome.runtime.sendMessage({type: "connect-local"});
    return;
  }
  screen = "disclosure";
  await render();
}

// Found on this computer: the person chooses it (the default) or a remote server.
let chosen: "local" | "remote" = "local";

function choose(choice: "local" | "remote", focus = false): void {
  chosen = choice;
  for (const card of document.querySelectorAll<HTMLElement>("[data-choice]")) {
    const on = card.dataset["choice"] === choice;
    card.setAttribute("aria-checked", String(on));
    card.tabIndex = on ? 0 : -1;
    if (on && focus) card.focus();
  }
  // Both panels keep their place in the slot (its height is the taller one's); the one
  // not chosen is inert -- no clicks, focus or reading -- and not drawn.
  for (const panel of document.querySelectorAll<HTMLElement>("[data-panel]")) {
    const on = panel.dataset["panel"] === choice;
    panel.inert = !on;
    panel.classList.toggle("dp-found__panel--off", !on);
  }
  if (choice === "remote" && !focus) $<HTMLInputElement>("#server-found").focus();
}

document.addEventListener("keydown", (event) => {
  // The radio group's arrows, as the wizard's: either way flips between the two.
  const card = (event.target as HTMLElement).closest<HTMLElement>("[data-choice]");
  if (!card || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  choose(card.dataset["choice"] === "local" ? "remote" : "local", true);
});
// Enter in the address field connects, as the Connect button does.
$<HTMLFormElement>("#remote-found").addEventListener("submit", (event) => {
  event.preventDefault();
  void connectRemote(event.currentTarget as HTMLFormElement);
});

async function openDownloadPulse(server?: string): Promise<void> {
  await chrome.runtime.sendMessage({type: "dp-open", ...(server ? {server} : {})});
  if (!standalone) window.close();
}

// The person's DownloadPulse appearance, as soon as it is known (and whenever it changes).
void appearance().then((value) => applyAppearance(document.documentElement, value));
localize(document);
placeGlyphs(document);
for (const link of document.querySelectorAll<HTMLAnchorElement>(".dp-disclosure__policy")) link.href = PRIVACY_URL;
choose("local");
// The address hint's examples are literal (an address is no word to translate), each set
// apart in the theme's literal colour (operator, 2026-11-18): the sentence is translated
// around two markers, which become the examples' own elements.
{
  const hint = $('[data-testid="remote-hint"]');
  const parts = message("remoteAddressHint", ["\u0001", "\u0002"]).split(/(\u0001|\u0002)/);
  hint.replaceChildren(...parts.map((part) => {
    if (part !== "\u0001" && part !== "\u0002") return document.createTextNode(part);
    return span("dp-literal", part === "\u0001" ? "downloadpulse.example.com" : "192.168.1.20:8095");
  }));
}
// The right-click way names the menu item as the menu itself says it, in every language.
text('[data-testid="welcome-right-click"]', message("welcomeRightClick", [message("menuSend")]));
for (const input of document.querySelectorAll<HTMLInputElement>("[data-i18n-placeholder]")) {
  input.placeholder = message(input.dataset["i18nPlaceholder"] ?? "");
}
for (const element of document.querySelectorAll<HTMLElement>("[data-i18n-aria]")) {
  element.setAttribute("aria-label", message(element.dataset["i18nAria"] ?? ""));
}
for (const element of document.querySelectorAll<HTMLElement>("[data-i18n-label]")) {
  element.setAttribute("aria-label", message(element.dataset["i18nLabel"] ?? ""));
  element.title = message(element.dataset["i18nLabel"] ?? "");
}
document.addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  if (input.dataset["captureSwitch"] !== undefined) {
    // First, in the gesture itself: the permission request (setCapture).
    void setCapture(input.checked, input.dataset["testid"] === "capture-setting"
      ? $('[data-testid="capture-note"]') : null);
    return;
  }
  if (input.dataset["captureMin"] !== undefined) {
    settingsEdits += 1;
    void saveSettings({captureMinMB: Number(input.value)});
    return;
  }
  if (input.dataset["captureTypes"] !== undefined) {
    settingsEdits += 1;
    const typed = fileTypes(input.value);
    input.value = typed.join(", ");
    void saveSettings({captureSkipTypes: typed});
    return;
  }
  if (input.dataset["testid"] === "device-name" && input.checked) {
    // Firefox: the browser and system are technical data, sent only with its optional consent.
    const firefox = (globalThis as unknown as {browser?: {permissions?: {request(r: {data_collection: string[]}): Promise<boolean>}}}).browser;
    if (firefox?.permissions && /Firefox\//.test(navigator.userAgent)) {
      void firefox.permissions.request({data_collection: ["technicalAndInteraction"]})
        .then((granted) => { if (!granted) input.checked = false; }, () => { input.checked = false; });
    }
  }
  // What the person chose, read now: never after an await, when a redraw may have changed the box.
  const checked = input.checked;
  if (input.dataset["setting"] || input.dataset["testid"] === "site-on") settingsEdits += 1;
  if (input.dataset["setting"]) void saveSettings({[input.dataset["setting"]]: checked});
  if (input.dataset["notify"] && input.dataset["server"]) {
    // That server's own, by its origin (EC09); takes effect for its next notification.
    void changeConnection({change: "notify", server: input.dataset["server"], kind: input.dataset["notify"] as NotifyKind, on: checked});
  }
  if (input.dataset["testid"] === "site-on") {
    const site = input.closest<HTMLElement>("[data-site]")?.dataset["site"] ?? "";
    void saveSettings((chosen) => ({offSites: checked
      ? chosen.offSites.filter((item) => item !== site) : [...chosen.offSites, site]}));
  }
});
document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  const card = target.closest<HTMLElement>("[data-choice]");
  if (card) {
    choose(card.dataset["choice"] as "local" | "remote");
    return;
  }
  const job = target.closest<HTMLElement>("button[data-job-action]");
  if (job) {
    void act(job.dataset["job"] ?? "", job.dataset["server"] ?? "", job.dataset["jobAction"] ?? "", drawnEntries.get(job));
    return;
  }
  const site = target.closest<HTMLElement>("[data-remove-site]")?.dataset["removeSite"];
  if (site) {
    void saveSettings((chosen) => ({offSites: chosen.offSites.filter((item) => item !== site)}));
    return;
  }
  const button = target.closest<HTMLElement>("button[data-action]");
  const action = button?.dataset["action"];
  if (action === "settings" || action === "back") {
    view = action === "settings" ? "settings" : "main";
    $('[data-testid="connection-note"]').hidden = true;
    void render().then(() => $<HTMLElement>(view === "settings" ? "[data-action='back']" : "[data-action='settings']").focus());
  } else if (action === "details") {
    const open = button!.getAttribute("aria-expanded") !== "true";
    button!.setAttribute("aria-expanded", String(open));
    const many = button!.getAttribute("aria-controls") === "servers";
    $("#facts").hidden = many || !open;
    $("#servers").hidden = !many || !open;
  } else if (action === "clear-list") {
    void clearFinished();
  } else if (action === "open") {
    // Two or more servers: [Open ▾] lists them; one: it opens, as before.
    if (button!.getAttribute("aria-haspopup") === "menu") {
      void openMenu("open", button!, () => true, (server) => void openDownloadPulse(server));
    } else {
      void openDownloadPulse();
    }
  } else if (action === "quick-more") {
    // Add to another server: an unreachable one can't be chosen (a send never falls back).
    void openMenu("quick", button!, (reach) => !failed(reach), (server) => quickAdd(server));
  } else if (action === "add-server") {
    if (button!.getAttribute("aria-disabled") === "true") return;
    // Already agreed to: the pairing starts at discovery, skipping the welcome and the disclosure.
    void startConnecting();
  } else if (action === "add-cancel") {
    screen = null;
    void chrome.runtime.sendMessage({type: "cancel"});
  } else if (action === "server-default") {
    const server = button!.dataset["server"] ?? "";
    refocus = {server, what: "star"};
    void changeConnection({change: "default", server});
  } else if (action === "server-rename") {
    const server = button!.dataset["server"] ?? "";
    renaming = {server, problem: null};
    refocus = {server, what: "rename"};
    void servers().then((list) => renderServers(list, shownNow, true));
  } else if (action === "dialog-cancel") {
    $<HTMLDialogElement>("dialog.dp-dialog").close();
  } else if (action === "dialog-confirm") {
    if ($<HTMLDialogElement>("dialog.dp-dialog").dataset["step"] === "stop") confirmStop();
    else void confirmDisconnect();
  } else if (action === "connect-chosen") {
    if (chosen === "remote") {
      const form = $<HTMLFormElement>("#remote-found");
      if (form.reportValidity()) void connectRemote(form);
    } else {
      void pairing().then((pending) => {
        if (pending?.state === "found") void chrome.runtime.sendMessage({type: "pair-local", origin: pending.server});
      });
    }
  } else if (action === "disconnect") {
    // Never removed silently (WS-X1): the dialog says what happens, and the person confirms.
    $('[data-testid="connection-note"]').hidden = true;
    void openDisconnect(button!.dataset["server"] ?? "", button!);
  } else if (action === "connect-local") {
    void startConnecting();
  } else if (action === "codes-match") {
    // The person compared the numbers here with DownloadPulse's window (AC-01, D-B1).
    (button as HTMLButtonElement).disabled = true;
    void chrome.runtime.sendMessage({type: "codes-match"});
  } else if (action === "secure-connection") {
    void defaultConnection().then((connected) => connected
      && chrome.runtime.sendMessage({type: "secure-connection", server: connected.server}));
  } else if (action === "reconnect") {
    // Connect again (AC-01): this connection, which cannot be verified, is forgotten here and a new
    // secure pairing starts, approved in DownloadPulse's window.
    (button as HTMLButtonElement).disabled = true;
    void defaultConnection().then((connected) => connected
      && chrome.runtime.sendMessage({type: "dp-reconnect", server: connected.server}));
  } else if (action === "agree") {
    const named = $<HTMLInputElement>('[data-testid="device-name"]').checked;
    screen = null;
    // Already connected (paired before the disclosure, or it changed): agreeing unlocks that connection.
    void Promise.all([recordConsent(named), defaultConnection()]).then(([, connected]) =>
      connected ? render() : chrome.runtime.sendMessage({type: "connect-local"}));
  } else if (action === "screen-back") {
    screen = null;
    void render();
  } else if (action === "insecure-continue") {
    screen = null;
    // A saved connection held for its plain HTTP: the choice is recorded; else connect with it.
    void defaultConnection().then((connected) => connected
      ? changeConnection({change: "plain-http", server: connected.server, tokenId: connected.tokenId}).then(render)
      : connectTo(insecureTarget, insecureTarget, true));
  } else if (action === "cancel") {
    void chrome.runtime.sendMessage({type: action});
  } else if (action === "capture-yes") {
    void setCapture(true, $('[data-testid="capture-offer-note"]')).then((on) => { if (on) void render(); });
  } else if (action === "capture-no") {
    void setCapture(false, null).then(() => render());
  }
});
// Every server form: after something or nothing was found here, and after any failure.
for (const form of document.querySelectorAll<HTMLFormElement>('form[data-action="connect-remote"]')) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void connectRemote(event.currentTarget as HTMLFormElement);
  });
}
let quickTimer = 0;
// Quick Add is one row: a pasted list's line breaks become spaces, never dropped -- a text
// field strips newlines from its value, which would join the addresses (review, 2026-11-19).
$<HTMLInputElement>("#quick").addEventListener("paste", (event) => {
  const pasted = event.clipboardData?.getData("text/plain") ?? "";
  if (!/[\r\n]/.test(pasted)) return;
  event.preventDefault();
  const input = event.currentTarget as HTMLInputElement;
  const spaced = pasted.replace(/\s*[\r\n]+\s*/g, " ").trim();
  input.setRangeText(spaced, input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, "end");
  input.dispatchEvent(new Event("input", {bubbles: true}));
});
$<HTMLFormElement>("form[data-action='quick-add']").addEventListener("submit", (event) => {
  event.preventDefault();
  quickAdd();
});

/** Quick Add: to ``server``, else (Add itself) the default. */
function quickAdd(server?: string): void {
  const input = $<HTMLInputElement>("#quick");
  const button = $<HTMLButtonElement>("form[data-action='quick-add'] button");
  const result = $('[data-testid="quick-result"]');
  if (!input.value.trim()) return;
  button.disabled = true;
  void (chrome.runtime.sendMessage({type: "dp-quick-add", text: input.value, ...(server ? {server} : {})}) as
      Promise<{ok: boolean; text: string} | undefined>)
    .then((answer) => {
      const ok = Boolean(answer?.ok);
      result.textContent = answer?.text ?? message("sendFailed");
      result.title = result.textContent;
      result.dataset["ok"] = String(ok);
      if (ok) input.value = "";         // a failure keeps what was typed, to correct or try again
      clearTimeout(quickTimer);
      quickTimer = window.setTimeout(() => { result.textContent = ""; result.title = ""; delete result.dataset["ok"]; }, 4000);
    })
    .finally(() => { button.disabled = false; });
}
$<HTMLFormElement>("form[data-action='add-site']").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $<HTMLInputElement>("#site");
  const site = siteOf(input.value);
  if (!site) return;
  void saveSettings((chosen) => ({offSites: [...chosen.offSites, site]})).then(() => { input.value = ""; });
});
// ── the server list's keys and pointer (WS-X1) ─────────────────────────
document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;
  if (target instanceof HTMLInputElement && target.dataset["rename"] !== undefined) {
    if (event.key === "Enter") {
      event.preventDefault();
      void commitRename(target);
    } else if (event.key === "Escape") {
      event.preventDefault();
      const server = target.dataset["rename"]!;
      renaming = null;
      refocus = {server, what: "pencil"};
      void servers().then((list) => renderServers(list, shownNow, true));
    }
    return;
  }
  // A download's grab handle (WS2.2): Alt+Up / Alt+Down moves it one place among its server's movable ones.
  const jobHandle = target.closest<HTMLElement>(".dp-job__handle");
  if (jobHandle && event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    event.preventDefault();
    const server = jobHandle.dataset["server"] ?? "", id = jobHandle.dataset["job"] ?? "";
    const expected = offers[server]?.order ?? [];
    const at = expected.indexOf(id), to = at + (event.key === "ArrowUp" ? -1 : 1);
    if (at < 0 || to < 0 || to >= expected.length) return;
    const order = expected.slice();
    order.splice(to, 0, ...order.splice(at, 1));
    void moveJob(server, id, order, expected);
    return;
  }
  // The grab handle: Alt+Up / Alt+Down moves that server by one place, announced.
  const handle = target.closest<HTMLElement>(".dp-server__handle");
  if (handle && event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    event.preventDefault();
    void moveServer(handle.dataset["server"] ?? "", event.key === "ArrowUp" ? -1 : 1);
  }
});
document.addEventListener("focusout", (event) => {
  const field = event.target as HTMLElement;
  // Leaving the rename field keeps what was typed (Esc is the way out without it).
  if (field instanceof HTMLInputElement && field.dataset["rename"] !== undefined && renaming?.server === field.dataset["rename"]
      && field.isConnected) {
    void commitRename(field);
  }
});
// A download's row by its grab handle (WS2.2): among its server's movable rows only, the others staying put.
const movableRows = (server: string): HTMLElement[] =>
  [...document.querySelectorAll<HTMLElement>(`li.dp-job--movable[data-server="${CSS.escape(server)}"]`)];
document.addEventListener("pointerdown", (event) => {
  const handle = (event.target as HTMLElement).closest<HTMLElement>(".dp-job__handle");
  if (!handle || event.button !== 0) return;
  event.preventDefault();
  handle.setPointerCapture(event.pointerId);
  const server = handle.dataset["server"] ?? "";
  jobDragging = {server, id: handle.dataset["job"] ?? "", pointer: event.pointerId, moved: false,
    expected: (offers[server]?.order ?? []).slice()};
  handle.closest("li")!.classList.add("dp-job--dragging");
});
document.addEventListener("pointermove", (event) => {
  if (!jobDragging || event.pointerId !== jobDragging.pointer) return;
  const rows = movableRows(jobDragging.server);
  const row = rows.find((item) => item.dataset["jobId"] === jobDragging!.id);
  if (!row) return;
  // It takes the place of the movable row the pointer is over; the rows between shift by one.
  const over = rows.find((item) => {
    const box = item.getBoundingClientRect();
    return item !== row && event.clientY >= box.top && event.clientY <= box.bottom;
  });
  if (!over) return;
  const down = rows.indexOf(over) > rows.indexOf(row);
  over.parentElement!.insertBefore(row, down ? over.nextElementSibling : over);
  jobDragging.moved = true;
});
function endJobDrag(event: PointerEvent): void {
  if (!jobDragging || event.pointerId !== jobDragging.pointer) return;
  const {server, id, moved: changed, expected} = jobDragging;
  jobDragging = null;
  document.querySelector(".dp-job--dragging")?.classList.remove("dp-job--dragging");
  const waiting = drawWhenDropped;
  drawWhenDropped = false;
  const order = movableRows(server).map((item) => item.dataset["jobId"] ?? "");
  // Dropped where it was: nothing to ask; what changed meanwhile is drawn now.
  if (!changed || order.join("\n") === expected.join("\n")) {
    if (waiting) void renderList();
    return;
  }
  void moveJob(server, id, order, expected);
}
document.addEventListener("pointerup", endJobDrag);
document.addEventListener("pointercancel", endJobDrag);
document.addEventListener("pointerdown", (event) => {
  const handle = (event.target as HTMLElement).closest<HTMLElement>(".dp-server__handle");
  if (!handle || event.button !== 0) return;
  event.preventDefault();
  handle.setPointerCapture(event.pointerId);
  dragging = {server: handle.dataset["server"] ?? "", pointer: event.pointerId, moved: false};
  handle.closest("li")!.classList.add("dp-server--dragging");
});
document.addEventListener("pointermove", (event) => {
  if (!dragging || event.pointerId !== dragging.pointer) return;
  const container = $('[data-testid="servers"]');
  const block = container.querySelector<HTMLElement>(`li[data-server="${CSS.escape(dragging.server)}"]`);
  if (!block) return;
  // The block goes where the pointer is among the others' middles.
  const others = [...container.querySelectorAll<HTMLElement>("li[data-server]")].filter((item) => item !== block);
  const before = others.find((item) => {
    const box = item.getBoundingClientRect();
    return event.clientY < box.top + box.height / 2;
  });
  if (before ? block.nextElementSibling === before : block === container.lastElementChild) return;
  container.insertBefore(block, before ?? null);
  dragging.moved = true;
});
function endDrag(event: PointerEvent): void {
  if (!dragging || event.pointerId !== dragging.pointer) return;
  const {server, moved: changed} = dragging;
  dragging = null;
  const container = $('[data-testid="servers"]');
  container.querySelector(".dp-server--dragging")?.classList.remove("dp-server--dragging");
  if (!changed) return;
  const order = [...container.querySelectorAll<HTMLElement>("li[data-server]")].map((item) => item.dataset["server"] ?? "");
  refocus = {server, what: "handle"};
  void changeConnection({change: "order", order}).then(() => movedSay(server, order));
}
document.addEventListener("pointerup", endDrag);
document.addEventListener("pointercancel", endDrag);
{
  const dialog = $<HTMLDialogElement>("dialog.dp-dialog");
  // Esc cancels -- except while it disconnects, when both buttons wait too.
  dialog.addEventListener("cancel", (event) => { if (dialog.dataset["step"] === "busy") event.preventDefault(); });
  // Closed by Cancel or Esc: the focus goes back. (After a disconnect, confirmDisconnect returns it once the views are redrawn.)
  dialog.addEventListener("close", () => { if (dialog.dataset["step"] !== "busy") returnFocus(); });
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "appearance" in changes) void appearance().then((value) => applyAppearance(document.documentElement, value));
  // The status alone changes every look: redraw only it, so the list (and a focused control) stays put.
  // A queue order alone moves rows of the list: nothing else is drawn, and nothing asked again for it.
  const keys = Object.keys(changes);
  const status = keys.filter((key) => isStateKey(key, "reach")), order = keys.filter((key) => isStateKey(key, "queueShown"));
  if (status.length + order.length < keys.length) return void render();
  if (status.length) void renderReach();
  if (order.length && !$('section[data-state="connected"]').hidden) void renderList();
});
void render();
if (!standalone) {
  // While the dropdown is open, the list and the status are kept fresh (WS-E3 B1).
  void chrome.runtime.sendMessage({type: "dp-popup-open"});
  setInterval(() => void chrome.runtime.sendMessage({type: "dp-popup-open"}), 4000);
  // DownloadPulse's queue order, read on the same cadence: a change made elsewhere is shown here too.
  setInterval(() => void askQueues(), 4000);
  setInterval(() => void renderReach(), 5000);
}
