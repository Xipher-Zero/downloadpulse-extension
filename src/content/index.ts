// SPDX-License-Identifier: GPL-2.0-or-later
// The in-page surfaces (WS-E2 B3, B4, B6), in every frame: the hover icon
// beside a download link, the video-player button, and the quiet toast that
// answers a submission. Each is drawn in the top layer (popover) inside a
// closed shadow root, so no page style or overlay reaches it (spike S3).
//
// This script makes no network request, reads no storage and holds no
// secret (WS-E2 §3): it asks the background whether it may offer anything,
// and hands the background a URL to send.
//
// The page it runs in is not trusted to drive it (1.0.8, WS-A3): a button is
// placed, shown and pressed only by the person's own input (``isTrusted``),
// its host is a built-in element whose look and place no page style or script
// can change unnoticed, and a press counts only on a button that was drawn,
// unhidden and uncovered, where the person pressed, for long enough to be seen.
// Where the browser can't say whether a button is covered (Gecko), a frame
// offers no buttons, nor a page with anything of its own in the top layer.

import {parseAppearance} from "../shared/appearance";
import {extractUrls, isDownloadCandidate, isIndexerLink, urlAt} from "../shared/classify";
import {message} from "../shared/i18n";
import {pageColours, type PageColours} from "../shared/page-theme";

const BUTTON = 22;
const HIDE_DELAY_MS = 300;
const GAP = 8;   // between a link's text and the icon
const SLACK = 4; // around a link's text, still on it
const TOAST_MS = 3500;
/**
 * A press counts only on a button that had stood still where it is drawn this long when the person
 * pressed it (operator, 2026-11-27): about the quickest a person reacts to something that appears
 * (simple visual reaction time is some 200-250 ms), so a press this soon can't be aimed at the
 * button -- it was already on its way to whatever the button came up over. A person who sees the
 * button and moves to it takes longer, so they never meet this.
 */
const STILL_MS = 200;
/** A selection made this soon after the person's own pointer or key input is theirs; later, the page's. */
const INPUT_WINDOW_MS = 1000;
/** How long the background has to say what may be offered: unanswered by then (a read of its
 * storage that never ends, say; the browser itself ends the question of a worker it stops), nothing may be,
 * and the question is over, so a later one can be asked. */
const ANSWER_MS = 3_000;
/** A server as the ▾ list shows it (WS-X1): an ID that means nothing outside the extension, never an address. */
interface PageServer { id: string; name: string; reachable: boolean; isDefault: boolean }
/** ``zoom``: the tab's zoom (1.0.15), to read the pointer's movement (screen pixels) in the page's pixels. */
interface Offer { hover: boolean; video: boolean; colours: PageColours; servers: PageServer[]; zoom: number }
const prefersDark = () => matchMedia("(prefers-color-scheme: dark)").matches;
let offer: Offer | null = null;
let askedAt = 0;
let asking: Promise<Offer> | null = null;

/** What this frame may offer, as the background says (connected, and the person's settings for this site).
 * Kept for 5 s; once that has passed, every caller waits for the one fresh answer (never the expired one),
 * and never longer than ``ANSWER_MS``: a refusal or no answer is kept for the 5 s too, as "nothing". */
function mayOffer(): Promise<Offer> {
  if (offer !== null && Date.now() - askedAt < 5_000) return Promise.resolve(offer);
  asking ??= ask().finally(() => { asking = null; });
  return asking;
}

async function ask(): Promise<Offer> {
  let fresh: Offer;
  let deadline = 0;
  try {
    // An answer after the deadline is nobody's: the race is over, and it changes nothing.
    const state = await Promise.race([chrome.runtime.sendMessage({type: "dp-state"}),
      new Promise<never>((_, over) => { deadline = window.setTimeout(() => over(new Error("unanswered")), ANSWER_MS); })]) as
      {hover?: boolean; video?: boolean; appearance?: unknown; servers?: unknown; zoom?: unknown} | undefined;
    const zoom = typeof state?.zoom === "number" && state.zoom >= 0.25 && state.zoom <= 5 ? state.zoom : 1;
    fresh = {hover: Boolean(state?.hover), video: Boolean(state?.video),
      colours: pageColours(parseAppearance(state?.appearance), prefersDark() ? "dark" : "light"),
      servers: pageServers(state?.servers), zoom};
  } catch {
    fresh = {hover: false, video: false, colours: pageColours(null, prefersDark() ? "dark" : "light"), servers: [], zoom: 1};
  } finally {
    clearTimeout(deadline);
  }
  offer = fresh;
  askedAt = Date.now();
  paint(fresh.colours);
  return fresh;
}


/** The background's list of servers, as far as it is well formed (two or more, or none). */
function pageServers(value: unknown): PageServer[] {
  if (!Array.isArray(value)) return [];
  const list = value.filter((item): item is PageServer => typeof item?.id === "string" && Boolean(item.id)
    && typeof item.name === "string").map((item) => ({id: item.id, name: item.name, reachable: item.reachable === true,
    isDefault: item.isDefault === true}));
  return list.length > 1 ? list : [];
}

// The page surfaces in the person's DownloadPulse theme (src/shared/page-theme.ts):
// the send button is DownloadPulse's primary button material, a toast its
// surface with the state colour along its edge. Set on each layer's host.
// The host's look and place (1.0.8, WS-A3): set here with !important, which outranks any page rule
// or inline style on the host (an important declaration inside a shadow tree wins over the outer
// one), so a page can't hide, fade, scale, clip or cover the button. Where it stands is its inline
// left/top, also !important, checked against the extension's own record before a press counts.
const HOST_STYLE: Record<string, string> = {
  position: "fixed", margin: "0", padding: "0", border: "0", background: "transparent", overflow: "visible",
  width: "auto", height: "auto", "min-width": "0", "min-height": "0", "max-width": "none", "max-height": "none",
  "box-sizing": "content-box", "box-shadow": "none", outline: "none", float: "none", opacity: "1", visibility: "visible",
  transform: "none", translate: "none", scale: "none", rotate: "none", "offset-path": "none", zoom: "1",
  filter: "none", "backdrop-filter": "none", "clip-path": "none", clip: "auto", mask: "none", "-webkit-mask-box-image": "none",
  "mix-blend-mode": "normal", "z-index": "2147483647", "pointer-events": "auto", transition: "none", animation: "none",
  "content-visibility": "visible", contain: "none", "will-change": "auto", perspective: "none",
  // Anchor positioning and self-alignment move an absolutely placed box without touching its left/top
  // (review, 2026-11-27); view transitions and anchors let a page draw over or beside it as its own.
  "position-area": "none", "inset-area": "none", "position-anchor": "auto", "position-try-fallbacks": "none",
  "position-try-order": "normal", "position-visibility": "always", "anchor-name": "none", "anchor-scope": "none",
  "justify-self": "auto", "align-self": "auto", "place-self": "auto", "view-transition-name": "none",
  "writing-mode": "horizontal-tb",
  // Inherited into the shadow root: a page's rtl would swap the ↓ and the ▾ inside a layer of the same size (R2-1).
  direction: "ltr", "unicode-bidi": "normal",
};
const HOST_RULES = Object.entries(HOST_STYLE).map(([name, value]) => `${name}: ${value} !important;`).join(" ");
const STYLE = `
  :host { all: initial; }
  :host(:popover-open) { ${HOST_RULES} display: block !important; }
  :host(:not(:popover-open)) { display: none !important; }
  :host::before, :host::after { content: none !important; display: none !important; }
  :host::backdrop { display: none !important; background: none !important; }
  button { all: unset; box-sizing: border-box; width: ${BUTTON}px; height: ${BUTTON}px; border-radius: 50%;
    display: grid; place-items: center; cursor: pointer; background: var(--dp-primary);
    border: 1px solid var(--dp-primary-border); color: var(--dp-primary-text);
    box-shadow: 0 1px 4px rgba(0,0,0,.35); transition: filter .14s ease; }
  button:hover { filter: brightness(1.08); }
  button:focus-visible { box-shadow: 0 0 0 3px var(--dp-focus); }
  svg { width: 13px; height: 13px; }
  .count { position: absolute; inset-block-start: -7px; inset-inline-end: -9px; min-width: 15px; height: 15px;
    padding: 0 4px; box-sizing: border-box; border-radius: 999px; display: grid; place-items: center;
    font: 700 10px/1 system-ui, sans-serif; color: var(--dp-text); background: var(--dp-surface);
    border: 1px solid var(--dp-primary-border); }
  .batch { position: relative; }
  .toast { font: 13px/1.35 system-ui, sans-serif; padding: 8px 12px; border-radius: 8px; max-width: 320px;
    color: var(--dp-text); background: var(--dp-surface); border: 1px solid var(--dp-border);
    border-inline-start: 4px solid var(--dp-success); box-shadow: 0 4px 16px rgba(0,0,0,.3); cursor: pointer;
    /* It fades out as it is withdrawn from the page (TOAST_MS + 300 ms: removed). */
    animation: dp-toast-leave .3s ease ${TOAST_MS}ms forwards; }
  @keyframes dp-toast-leave { to { opacity: 0; visibility: hidden; } }
  .toast.error { border-inline-start-color: var(--dp-error); }
  /* Two or more servers (WS-X1): [↓|▾], the ▾ shown while the pointer is on it (always, on a touch
     screen), and the servers' list under it, in the same layer. */
  .split { display: grid; justify-items: start; gap: 4px; }
  .row { display: flex; align-items: center; }
  .row > button.main { border-start-end-radius: 0; border-end-end-radius: 0; }
  button.more { width: 14px; border-radius: 0 999px 999px 0; border-inline-start-width: 0; visibility: hidden; }
  :host(:hover) button.more, .row:focus-within button.more, .split.touch button.more, .split.open button.more { visibility: visible; }
  button.more svg { width: 10px; height: 10px; }
  .list { display: none; min-width: 140px; max-width: 260px; padding: 4px; border-radius: 8px; background: var(--dp-surface);
    border: 1px solid var(--dp-border); box-shadow: 0 4px 16px rgba(0,0,0,.3); }
  .split.open .list { display: grid; }
  button.item { width: auto; height: auto; min-height: 26px; border-radius: 6px; padding: 3px 8px; display: flex; gap: 7px;
    align-items: center; justify-content: flex-start; background: transparent; border: 0; box-shadow: none; color: var(--dp-text);
    font: 600 12.5px/1.2 system-ui, sans-serif; text-align: start; white-space: nowrap; }
  button.item:hover:not([aria-disabled="true"]), button.item:focus-visible { background: color-mix(in srgb, var(--dp-primary) 18%, transparent); filter: none; }
  button.item[aria-disabled="true"] { opacity: .5; cursor: not-allowed; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dp-success); flex: 0 0 auto; }
  .dot.away { background: var(--dp-error); }
  .name { overflow: hidden; text-overflow: ellipsis; }
  button.item svg { width: 12px; height: 12px; fill: currentColor; }`;
const layers: Layer[] = [];

/** Every layer in the theme's colours. */
function paint(colours: PageColours): void {
  for (const made of layers) colour(made, colours);
}

/** The theme's colours as the layer's own custom properties, set inside its shadow root with
 * !important: a page rule on the host (``--dp-primary: transparent !important``) can't blank the button. */
function colour(made: Layer, colours: PageColours): void {
  made.colours.textContent = `:host { ${Object.entries({primary: colours.primary, "primary-border": colours.primaryBorder,
    "primary-text": colours.primaryText, focus: colours.focus, surface: colours.surface, text: colours.text,
    border: colours.border, success: colours.success, error: colours.error})
    // The extension's own palette values; anything that could end the declaration is left out.
    .filter(([, value]) => !/[;{}<>\\]/.test(value))
    .map(([name, value]) => `--dp-${name}: ${value} !important;`).join(" ")} }`;
}
const SVG = "http://www.w3.org/2000/svg";

/** The download arrow, built from elements (no markup strings in a page). */
function arrow(): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  for (const [name, value] of [["viewBox", "0 0 24 24"], ["fill", "none"], ["stroke", "currentColor"],
    ["stroke-width", "2.5"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]]) {
    svg.setAttribute(name!, value!);
  }
  for (const d of ["M12 4v12", "m6 11 6 6 6-6", "M5 20h14"]) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/** A small glyph from path data (the ▾, the default's ★). */
function glyphOf(paths: string[], fill = false): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  for (const [name, value] of [["viewBox", "0 0 24 24"], ["fill", fill ? "currentColor" : "none"], ["stroke", "currentColor"],
    ["stroke-width", "2.5"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]]) {
    svg.setAttribute(name!, value!);
  }
  for (const d of paths) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}
const CHEVRON = ["m6 9 6 6 6-6"];
const STAR = ["M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"];

/**
 * A layer the extension draws on a page, and whether it is shown -- its own record, never read
 * back from the page: where it put it (``at``), where it is drawn (``drawn``: the box the browser
 * reports, looked at every frame) and since when it has been drawn there (``placedAt``), since when
 * it has been up (``shownAt``), since when the browser has seen it drawn and uncovered
 * (``seenSince``), and the person's last press on its button (``pressedAt``).
 */
interface Layer {
  host: HTMLElement; root: ShadowRoot; colours: HTMLStyleElement; shown: boolean;
  at: Record<string, string>; drawn: DOMRect | null; placedAt: number; shownAt: number; seenSince: number | null;
  pressedAt: number;
  /** The kind of pointer the last press was made with ("mouse", "pen", "touch"). */
  pressedWith: string;
}

/**
 * Whether the browser can say a layer is drawn uncovered (Intersection Observer v2, Chromium):
 * then it is watched, and a press counts only while it is. Elsewhere (Gecko) the page's own
 * top-layer elements are compared instead (``coveredByPage``).
 */
const seesCover = typeof IntersectionObserverEntry !== "undefined" && "isVisible" in IntersectionObserverEntry.prototype;
/**
 * Whether this frame may draw buttons at all. In a frame, the page around it can fade or cover it
 * where nothing inside the frame can see (an iframe at opacity 0, a decoy above it): only where the
 * browser itself says a button is drawn uncovered (Chromium) are buttons offered in frames
 * (operator, 2026-11-27). Elsewhere a frame offers none; right-click and Firefox's URL-bar icon still send.
 */
const buttonsHere = seesCover || window === window.top;
const sight = seesCover ? new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const made = layers.find((item) => item.host === entry.target);
    if (!made) continue;
    const seen = entry.isIntersecting && (entry as IntersectionObserverEntry & {isVisible?: boolean}).isVisible === true;
    made.seenSince = seen ? (made.seenSince ?? entry.time) : null;
  }
}, {threshold: [0, 1], trackVisibility: true, delay: 100} as IntersectionObserverInit) : null;

/** Its look and place, set on the host itself as well, !important (a page's own rules lose to both). */
function harden(made: Layer): void {
  for (const [name, value] of [...Object.entries(HOST_STYLE), ...Object.entries(made.at)]) {
    made.host.style.setProperty(name, value, "important");
  }
}

function layer(): Layer {
  // A built-in element (1.0.8, WS-A3): a page can define a custom element of any name the
  // extension might use, run its own code as it is made and take its closed shadow root
  // (attachInternals); it can define no element called div.
  const host = document.createElement("div");
  host.setAttribute("popover", "manual");
  const root = host.attachShadow({mode: "closed"});
  const style = document.createElement("style");
  style.textContent = STYLE;
  const colours = document.createElement("style");
  root.append(style, colours);
  const made: Layer = {host, root, colours, shown: false, at: {inset: "auto"}, drawn: null, placedAt: 0, shownAt: 0,
    seenSince: null, pressedAt: -Infinity, pressedWith: ""};
  layers.push(made);
  colour(made, offer?.colours ?? pageColours(null, prefersDark() ? "dark" : "light"));
  harden(made);
  sight?.observe(host);
  return made;
}

/**
 * How the person's own pointer came onto each button (1.0.9, AUDIT-1.0.9 R2-1). A press with a
 * mouse or a pen counts only once their pointer has been seen off the button and then on it, both
 * since it was shown or last moved: a button a page has drawn under a pointer that hasn't moved --
 * after the person's click, where they will click again -- is never pressed by that next click,
 * nor by a tremble on the spot. Fails closed: a page that keeps the pointer's moves from this
 * listener (its own capture listener, registered first, stopping them) only keeps every press from
 * counting. Leaving a button takes its entry back, and a frame the page around it slides under the
 * pointer (judged against the pointer's own movement, below) starts its buttons anew.
 */
interface Approach { leftAt?: number; enteredAt?: number }
const approach = new WeakMap<Element, Approach>();
const drawnAt = new WeakMap<Element, string>();
/**
 * Where the pointer was last seen in the page, and when (a move, or a press or release with a mouse or a
 * pen). ``stale``: seen too long before a button was placed to say where the pointer is now (R2-1).
 */
let pointerInFrame: {x: number; y: number; at: number; stale?: boolean} | null = null;
let pointerOnScreen: string | null = null;
/**
 * How far the frame may seem to move under the pointer and still be standing still: the browser
 * rounds ``movementX/Y`` to whole pixels and a scaled display reports half pixels (1.0.11). Per move;
 * in total since the button was placed, FRAME_DRIFT.
 */
const FRAME_SLACK = 2;
/**
 * The top frame (1.0.15, AUDIT 1.0.12 R2-1). A page can keep the pointer's moves from this listener,
 * so where it was last seen may be long out of date. When a button is placed, that place still counts
 * as where the next move starts only if it was seen at most this long before what brought the button
 * up (``placeCause``): the move onto a link for its icon, the release or key that made a selection
 * for its button. Seen earlier, it is stale: a move counts from it only as a nudge (NUDGE_PX), the
 * person's resting hand, never as a pointer that came from afar. No age limit otherwise: a person may
 * rest beside a button for as long as they like and then nudge onto it (G9-R, round 1).
 */
const SEEN_BEFORE_CAUSE_MS = 150;
/**
 * How far a move from a stale place may go and still count from it: a resting hand's nudge. The edge a
 * page could put that close to the pointer is AUDIT-1.0.9's accepted limitation (a tremble of a few px).
 */
const NUDGE_PX = 4;
/** When what is being placed now was brought up (``track``, ``offerSelection``); null: just now. */
let placeCause: number | null = null;
function placing(cause: number | null, place: () => void): void {
  placeCause = cause;
  try {
    place();
  } finally {
    placeCause = null;
  }
}
/**
 * In a frame, how far in all (in the screen's pixels) the frame may have moved under the pointer since a
 * button was placed and the button still count it as the pointer's own approach (1.0.15, AUDIT 1.0.12
 * R2-2). Added up since placement, the browser's whole-pixel truncation of the movement cancels out (it
 * stays under 1 px however long the hover, measured); a page walking the frame a pixel or two per move does not.
 * Only moves within FRAME_SLACK are added: one larger jump (a banner pushing the frame down) is judged on
 * its own (``shifted``) and starts the total again (G9-R, round 1).
 */
const FRAME_DRIFT = 1.5;
/** A frame's unexplained drift under each button since it was placed, in the page's pixels, and for which zoom. */
const drift = new WeakMap<Element, {x: number; y: number; zoom: number}>();
/** The tab's zoom changed, and the background's answer for the new one hasn't come: nothing is added meanwhile. */
let zoomPending = false;
let zoomEpoch = 0;
function watchZoom(): void {
  // The tab zoomed: the frame's pixels per screen pixel change (devicePixelRatio does; a frame need not resize).
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener("change", () => {
    zoomPending = true;
    zoomEpoch += 1;
    askedAt = 0;
    void mayOffer().finally(() => { zoomPending = false; zoomEpoch += 1; });
    watchZoom();
  }, {once: true});
}
watchZoom();
function placedNow(target: Layer, fresh = false): void {
  target.placedAt = performance.now();
  let anew = false;
  for (const button of target.root.querySelectorAll("button")) {
    const box = button.getBoundingClientRect();
    const where = [box.left, box.top, box.width, box.height].map(Math.round).join(",");
    if (fresh || drawnAt.get(button) !== where) {
      approach.set(button, {});
      drift.set(button, {x: 0, y: 0, zoom: zoomEpoch});
      anew = true;
    }
    drawnAt.set(button, where);
  }
  // Seen long before it was placed, where the pointer was is not known any more (R2-1): a page kept
  // its moves away while the person went on to its own button, and drew this one under the pointer there.
  if (anew && window === window.top && pointerInFrame && (placeCause ?? target.placedAt) - pointerInFrame.at > SEEN_BEFORE_CAUSE_MS) {
    pointerInFrame = {...pointerInFrame, stale: true};
  }
}
// A press or release with a mouse or a pen says where the pointer is as truly as a move does.
for (const type of ["pointerdown", "pointerup"]) {
  addEventListener(type, (event) => {
    const pointer = event as PointerEvent;
    if (!pointer.isTrusted || window !== window.top || (pointer.pointerType !== "mouse" && pointer.pointerType !== "pen")) return;
    pointerInFrame = {x: pointer.clientX, y: pointer.clientY, at: performance.now()};
  }, {capture: true, passive: true});
}
addEventListener("pointermove", (event) => {
  if (!event.isTrusted || event.pointerType === "touch") return;
  const now = performance.now();
  // Only the pointer's own movement says it is off a button or on it: a move at the same place is the
  // page changing under a still pointer (Chromium reports one, trusted), as when a page lays its own
  // element over the button for a moment and takes it away again. The first move seen says nothing
  // either: where the pointer was before it is unknown.
  //
  // In the top frame that is read from where the pointer is in the page (``clientX/Y``) alone: a page
  // can't move its own window on the screen, so a change there is the pointer's own. ``screenX/Y`` and
  // ``movementX/Y`` aren't to be trusted there: under Wayland ``screenX`` is in the screen's pixels and
  // Chromium (Brave, at 2x) delivers moves whose screen place and movement are stale -- 0 while the
  // pointer travels -- which read as the frame sliding under a still pointer and took every entry back
  // (1.0.9 and 1.0.10: a press with a mouse counted only now and then, or never).
  const before = pointerInFrame;
  pointerInFrame = {x: event.clientX, y: event.clientY, at: now};
  let moved: boolean;
  let shifted = false;
  let fromX: number;
  let fromY: number;
  // In a frame: this move's place in the frame unexplained by the pointer's own movement.
  let glideX = 0;
  let glideY = 0;
  // A move that goes no further from where the pointer was last seen than a nudge.
  const nudge = before !== null && Math.hypot(event.clientX - before.x, event.clientY - before.y) <= NUDGE_PX;
  if (window === window.top) {
    // A stale place (``placedNow``) counts only for a nudge from it: R2-1.
    const seen = before !== null && (!before.stale || nudge) ? before : null;
    moved = seen !== null && (event.clientX !== seen.x || event.clientY !== seen.y);
    [fromX, fromY] = seen ? [seen.x, seen.y] : [event.clientX, event.clientY];
  } else {
    // A frame the page around it can slide: moved by the screen place, and slid when its place in the
    // frame changed by other than the pointer's own movement (within FRAME_SLACK while it moves, not
    // at all while it stands still: a page sliding the frame a pixel at a time). Where these readings
    // are stale, the frame's buttons fail closed: a press refused, never one let through.
    // ``movementX/Y`` are the screen's pixels, the page's are zoomed (the tab's zoom, as the background says).
    const zoom = offer?.zoom ?? 1;
    const at = `${event.screenX},${event.screenY}`;
    moved = pointerOnScreen !== null && at !== pointerOnScreen;
    pointerOnScreen = at;
    const slack = moved ? FRAME_SLACK : 0.5;
    if (before !== null) {
      const unexplainedX = event.clientX - before.x - (moved ? event.movementX / zoom : 0);
      const unexplainedY = event.clientY - before.y - (moved ? event.movementY / zoom : 0);
      shifted = Math.abs(unexplainedX) > slack || Math.abs(unexplainedY) > slack;
      // Added up (R2-2), but never a stale reading: the browser truncates the screen place to whole
      // pixels for the movement, so a move of a whole pixel or more that reads 0 is stale (judged on its
      // own as above). Every other reading is added, so the truncation cancels out over the moves. Nor
      // while the zoom it is read with is out of date.
      if (moved && !shifted && !zoomPending) {
        const stale = (movement: number, change: number) => movement === 0 && Math.abs(change) * zoom >= 1;
        if (!stale(event.movementX, event.clientX - before.x)) glideX = unexplainedX;
        if (!stale(event.movementY, event.clientY - before.y)) glideY = unexplainedY;
      }
    }
    [fromX, fromY] = [event.clientX - event.movementX / zoom, event.clientY - event.movementY / zoom];
  }
  for (const made of layers) {
    if (!made.shown || !made.host.isConnected) continue;
    for (const button of made.root.querySelectorAll("button")) {
      // On it or off it by the button's own box, never by what the page's hit-testing finds there
      // (a page's own top-layer element over it would read as "off" while the pointer stays on it).
      const box = button.getBoundingClientRect();
      const where = [box.left, box.top, box.width, box.height].map(Math.round).join(",");
      const redrawn = drawnAt.get(button) !== where;          // moved within its layer: placed anew
      drawnAt.set(button, where);
      // A frame slid under the pointer more than FRAME_DRIFT in all since the button was placed -- a
      // pixel or two at a time, each within the slack (R2-2): nothing about the pointer's approach
      // counts any more, until the button is placed again (shown anew, moved, or its frame redrawn).
      const kept = drift.get(button);
      const total = redrawn || shifted || !kept || kept.zoom !== zoomEpoch ? {x: 0, y: 0, zoom: zoomEpoch} : kept;
      total.x += glideX;
      total.y += glideY;
      drift.set(button, total);
      // In the top frame, a button re-laid within its layer since the pointer was last seen: that place
      // counts only if it was seen just now, or for a nudge (R2-1, as ``placedNow``).
      if (redrawn && window === window.top && before !== null && now - before.at > SEEN_BEFORE_CAUSE_MS && !nudge) {
        approach.set(button, {});
        continue;
      }
      if (Math.max(Math.abs(total.x), Math.abs(total.y)) * (offer?.zoom ?? 1) > FRAME_DRIFT) {
        approach.set(button, {});
        continue;
      }
      const was: Approach = shifted || redrawn ? {} : approach.get(button) ?? {};
      const inBox = (x: number, y: number) => box.width > 0 && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
      const on = inBox(event.clientX, event.clientY);
      // Where this move started (above). A move that crossed onto the button enters it, as one after a
      // move seen off it does: a pointer that comes onto it in one step (a quick flick, the browser's
      // moves merged to one a frame) is still coming onto it.
      const from = inBox(fromX, fromY);
      if (!moved) approach.set(button, was);
      else if (!on) approach.set(button, {leftAt: now});
      else if ((was.leftAt !== undefined || !from) && was.enteredAt === undefined) approach.set(button, {...was, enteredAt: now});
      else approach.set(button, was);
    }
  }
}, {capture: true, passive: true});

/**
 * Whether the press just counted was made by touch: a tap can't be told from one a page placed the
 * button under (nothing hovers first), so what it sends is asked about in DownloadPulse's own
 * window, as every press is in Firefox (background ``fromButton``).
 */
let pressedByTouch = false;
const pressExtras = () => (pressedByTouch ? {confirm: true} : {});

/** Where a layer stands: its own record, set on the host (!important). Moved, it must stand still again before a press counts. */
function stand(target: Layer, at: Record<string, string>): void {
  for (const [name, value] of Object.entries(at)) target.host.style.setProperty(name, value, "important");
  // Kept as the browser writes it (it rounds a length), to compare with what the host says later.
  const written = Object.fromEntries(Object.keys(at).map((name) => [name, target.host.style.getPropertyValue(name)]));
  if (JSON.stringify(written) !== JSON.stringify(target.at)) placedNow(target);
  target.at = written;
  harden(target);
}

/**
 * Where the layer is drawn now, as the browser lays it out -- whatever moved it (its place, a page
 * rule, a zoom): changed, it has just been placed there, and must stand still again before a press
 * counts. Answers whether it moved.
 */
function settle(target: Layer): boolean {
  const box = target.host.getBoundingClientRect();
  const was = target.drawn;
  if (was && Math.abs(box.left - was.left) <= 1 && Math.abs(box.top - was.top) <= 1
      && Math.abs(box.width - was.width) <= 1 && Math.abs(box.height - was.height) <= 1) return false;
  target.drawn = box;
  // Seen uncovered only from now on, where it now stands.
  if (target.seenSince !== null) target.seenSince = performance.now();
  placedNow(target);
  return true;
}

/** A send button: placed and shown, only where this frame may draw one and nothing of the page's is in the top layer it can't see past. */
function place(target: Layer, left: number, top: number): void {
  if (!buttonsHere || (!seesCover && pageTopLayerOpen())) {
    withdraw(target);
    return;
  }
  // A page that zooms its root (html { zoom: 1.5 }) zooms the layer too, its place with it: the place
  // is given in the root's zoomed pixels, so the button stands where it was meant to (review, 2026-11-27).
  const zoom = Number(getComputedStyle(document.documentElement).zoom) || 1;
  const x = Math.max(2, Math.min(left, innerWidth - BUTTON * zoom - 2));
  const y = Math.max(2, Math.min(top, innerHeight - BUTTON * zoom - 2));
  stand(target, {left: `${x / zoom}px`, top: `${y / zoom}px`, right: "auto", bottom: "auto"});
  reveal(target);
  settle(target);
}

/**
 * Shown by putting the layer into the page and withdrawn by taking it out
 * (operator, 2026-11-18), with the extension's own record of which: the
 * browser's popover state is never read back to decide. The top layer is only
 * how it stays above the page.
 */
function reveal(target: Layer): void {
  if (!target.host.isConnected) document.documentElement.append(target.host);
  const fresh = !target.shown;
  if (fresh) {
    placedNow(target, true);
    target.shownAt = target.placedAt;
  }
  harden(target);
  target.shown = true;
  try {
    if (!target.host.matches(":popover-open")) target.host.showPopover();
  } catch {
    // already in the top layer: it is in the page and drawn either way
  }
  // Up again: watched afresh, so the browser says anew whether it is drawn uncovered (it reports only
  // changes, and one taken out and put back between two looks has not changed for it).
  if (fresh && sight) {
    target.seenSince = null;
    sight.unobserve(target.host);
    sight.observe(target.host);
  }
}

/** Withdraw a layer: out of the page entirely (operator, 2026-11-18), never left there hidden. */
function withdraw(target: Layer | null): void {
  if (!target) return;
  target.shown = false;
  target.seenSince = null;
  target.drawn = null;
  try {
    if (target.host.matches(":popover-open")) target.host.hidePopover();
  } catch {
    // a page that moved or removed the layer
  }
  target.host.remove();
}

// ── what the person saw (1.0.8, WS-A3) ────────────────────────────────────

const TOP_LAYER = [":popover-open", ":modal", ":fullscreen"];
const SHADOW_DEPTH = 8;

/**
 * Whether anything of the page's own is in the top layer (a popover, a modal dialog, fullscreen),
 * in its shadow trees too: drawn above the extension's layers or not, the extension can't tell
 * where the browser can't say (Gecko). Shadow trees nested deeper than it looks count as such.
 */
function pageTopLayerScan(): boolean {
  const ours = new Set<Element>(layers.map((item) => item.host));
  const look = (root: Document | ShadowRoot, depth: number): boolean => {
    for (const selector of TOP_LAYER) {
      try {
        for (const element of root.querySelectorAll(selector)) if (!ours.has(element)) return true;
      } catch {
        // a selector this browser does not know
      }
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const inner = ours.has(node as Element) ? null : shadowOf(node as Element);
      if (!inner) continue;
      if (depth >= SHADOW_DEPTH || look(inner, depth + 1)) return true;
    }
    return false;
  };
  return look(document, 0);
}

/** ``pageTopLayerScan``, its full walk at most every 100 ms (it is asked every frame a button is up); the page's own document every time. */
let scannedAt = -Infinity;
let scanned = false;
function pageTopLayerOpen(): boolean {
  const ours = new Set<Element>(layers.map((item) => item.host));
  for (const selector of TOP_LAYER) {
    try {
      for (const element of document.querySelectorAll(selector)) if (!ours.has(element)) return true;
    } catch {
      // a selector this browser does not know
    }
  }
  const now = performance.now();
  if (now - scannedAt >= 100) {
    scanned = pageTopLayerScan();
    scannedAt = now;
  }
  return scanned;
}

/** When the page last put something of its own into the top layer (above any layer already there). */
let pageRaisedAt = -Infinity;
const raised = (event: Event) => {
  if (layers.some((item) => item.host === event.target)) return;
  if ((event as Event & {newState?: string}).newState === "closed") return;
  if (event.type !== "fullscreenchange" && !(event.target instanceof HTMLElement && (event.target.hasAttribute("popover")
    || event.target instanceof HTMLDialogElement))) return;
  pageRaisedAt = performance.now();
};
for (const type of ["beforetoggle", "toggle", "fullscreenchange"]) addEventListener(type, raised, {capture: true});

/**
 * Where the browser can't say whether a layer is covered (Gecko): covered, as far as the extension
 * can tell, while anything of the page's own is in the top layer, or once the page has put anything
 * there since the layer went up -- drawn above it, even if it lets the press through
 * (``pointer-events: none``). (While a button is up, one found makes it go: ``watch``.)
 */
function coveredByPage(made: Layer): boolean {
  if (pageRaisedAt >= made.shownAt) return true;
  scannedAt = -Infinity;
  return pageTopLayerOpen();
}

/** Whether a computed look is as the extension drew it: shown, opaque, unscaled, unfiltered, unclipped. */
function drawnPlainly(style: CSSStyleDeclaration): boolean {
  const none = (name: string) => ["", "none"].includes(style.getPropertyValue(name).trim());
  return style.display !== "none" && style.visibility === "visible" && Number(style.opacity) >= 0.99
    && ["transform", "translate", "scale", "rotate", "filter", "clip-path", "mask-image", "offset-path", "position-area"].every(none)
    && ["", "normal"].includes(style.getPropertyValue("mix-blend-mode").trim())
    && ["", "1", "normal"].includes(style.getPropertyValue("zoom").trim());
}

/**
 * Whether a press on ``made``'s ``button`` is the person's, on the button as the extension drew it
 * (1.0.8, WS-A3): their own input (never a page's ``click()``), on the layer the extension shows,
 * still in its place in the page and the top layer, drawn where it was when they pressed and as
 * drawn (opaque, unscaled, unhidden), uncovered, standing still long enough before the press to
 * have been seen, and where they pressed. Anything else does nothing.
 */
function genuine(made: Layer, button: HTMLButtonElement, event: MouseEvent, item = false): boolean {
  if (!event.isTrusted || !made.shown || !buttonsHere) return false;
  // A server in the ▾ list (WS-X1) that can't be chosen now (unreachable) does nothing.
  if (item && button.getAttribute("aria-disabled") === "true") return false;
  const host = made.host;
  if (!host.isConnected || host.parentNode !== document.documentElement) return false;
  try {
    if (!host.matches(":popover-open")) return false;
  } catch {
    return false;
  }
  const now = performance.now();
  // Drawn where it was: moved by anything since the last look (a frame ago, or the press), it doesn't count.
  if (settle(made)) return false;
  // Where the extension put it, unchanged (a page's script may rewrite the host's inline style).
  if (Object.entries(made.at).some(([name, value]) => host.style.getPropertyValue(name) !== value)) return false;
  const hostStyle = getComputedStyle(host);
  // The button itself: no page rule reaches into its shadow root, only what it inherits from the host
  // (its own hover brightens it with a filter, so only these are looked at there).
  const buttonStyle = getComputedStyle(button);
  if (hostStyle.position !== "fixed" || !drawnPlainly(hostStyle) || buttonStyle.visibility !== "visible"
      || Number(buttonStyle.opacity) < 0.99) return false;
  // The page's own root: its opacity, clip and mask don't reach the top layer (either engine, measured
  // 2026-11-27); its filter does in Gecko (opacity(0) hides a top-layer box there, not in Chromium).
  const rootStyle = getComputedStyle(document.documentElement);
  if (rootStyle.display === "none" || (!seesCover && /opacity|url\(/.test(rootStyle.filter))) return false;
  const shown = button as HTMLButtonElement & {checkVisibility?(options?: object): boolean};
  if (shown.checkVisibility && !shown.checkVisibility({visibilityProperty: true, contentVisibilityAuto: true})) return false;
  const box = button.getBoundingClientRect();
  // A button is the size it is drawn; a list's entry, a line of it.
  const [low, wide, high] = item ? [BUTTON, 320, 48] : [BUTTON / 2, BUTTON * 2, BUTTON * 2];
  if (box.width < (item ? 40 : low) || box.width > wide || box.height < low / 2 + (item ? 5 : 0) || box.height > high) return false;
  const drawn = made.drawn!;
  if (box.left < drawn.left - 1 || box.right > drawn.right + 1 || box.top < drawn.top - 1 || box.bottom > drawn.bottom + 1) return false;
  let pressed: number;
  if (event.detail === 0) {
    // A key on the focused button (Enter, Space): the person's focus is on it, pressed now.
    if (made.root.activeElement !== button) return false;
    pressed = now;
  } else {
    // A pointer: pressed and released on the button itself, where it is drawn.
    pressed = made.pressedAt;
    if (now - pressed > 10_000) return false;
    // A mouse or a pen: brought onto the button by the person since it was placed (``placedNow``).
    const entered = approach.get(button)?.enteredAt;
    if (made.pressedWith !== "touch" && (entered === undefined || entered > pressed)) return false;
    if (event.clientX < box.left - 1 || event.clientX > box.right + 1 || event.clientY < box.top - 1 || event.clientY > box.bottom + 1) {
      return false;
    }
  }
  // Standing still where it is drawn, long enough before the press to have been seen there -- a list's
  // entry as long since the list opened (it grows the layer, which then stands anew: ``settle``).
  if (pressed - made.placedAt < STILL_MS) return false;
  if (item && pressed - (splits.get(made)?.openedAt ?? Infinity) < STILL_MS) return false;
  // Seen uncovered by the browser, without a break, for as long as it has to stand still before the
  // press (a page flicking a cover over it, leaving it bare a frame now and then, never gets there),
  // and nothing of the page's put into the top layer meanwhile.
  if (sight) return made.seenSince !== null && pressed - made.seenSince >= STILL_MS && pageRaisedAt < pressed - STILL_MS;
  return !coveredByPage(made);
}

/** A press on one of a layer's buttons: where it is drawn as it is pressed, and when (``genuine`` reads both). */
function pressable(made: Layer, button: HTMLButtonElement): void {
  button.addEventListener("pointerdown", (event) => {
    if (!event.isTrusted) return;
    made.pressedWith = event.pointerType;
    // Pressing it must not take the page's selection away (the batch button sends it).
    event.preventDefault();
    // Where it is drawn as it is pressed: moved since the last frame, it has only just stood there.
    settle(made);
    made.pressedAt = performance.now();
  });
}

/**
 * Two or more servers (WS-X1): the layer's [↓|▾] -- its row, the ▾, the list under it -- and since
 * when the list has been open. ``send`` is the layer's own (to a server by its ID; none: the default).
 */
interface Split { box: HTMLElement; row: HTMLElement; more: HTMLButtonElement; list: HTMLElement; openedAt: number;
  send: (server?: string) => void }
const splits = new WeakMap<Layer, Split>();
const touchScreen = () => matchMedia("(hover: none)").matches;

function sendButton(label: string, onSend: (server?: string) => void): Layer {
  const made = layer();
  const button = document.createElement("button");
  pressable(made, button);
  button.type = "button";
  button.className = "main";
  button.append(arrow());
  button.setAttribute("aria-label", label);
  button.title = label;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const person = genuine(made, button, event);
    made.pressedAt = -Infinity;
    pressedByTouch = event.detail !== 0 && made.pressedWith === "touch";
    if (person) onSend();
  });
  made.root.append(button);
  // The split, made now and used only while there are two or more servers (``fitServers``).
  const box = document.createElement("div");
  box.className = "split";
  const row = document.createElement("div");
  row.className = "row";
  const more = document.createElement("button");
  more.type = "button";
  more.className = "more";
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  more.setAttribute("aria-label", message("pageChooseServer"));
  more.title = message("pageChooseServer");
  more.append(glyphOf(CHEVRON));
  pressable(made, more);
  const list = document.createElement("div");
  list.className = "list";
  list.setAttribute("role", "menu");
  list.setAttribute("aria-label", message("pageChooseServer"));
  const split: Split = {box, row, more, list, openedAt: Infinity, send: onSend};
  splits.set(made, split);
  more.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    // Only the person's own press on the ▾ as drawn opens the list (it sends nothing itself).
    const person = genuine(made, more, event);
    made.pressedAt = -Infinity;
    if (!person) return;
    if (box.classList.contains("open")) closeList(made, true);
    // Opened by a key, or by the pointer on a link's or a video's button, the first server it can go
    // to has the focus (arrows, Enter, Esc); the selection's keeps the focus where it is, with the selection.
    else openList(made, event.detail === 0 || made !== batch);
  });
  list.addEventListener("keydown", (event) => {
    if (!event.isTrusted) return;
    const items = [...list.querySelectorAll<HTMLButtonElement>("button.item")];
    const at = items.indexOf(made.root.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      closeList(made, true);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      items[(at + step + items.length) % items.length]?.focus({preventScroll: true});
    }
  });
  return made;
}

/** The layer as one button, or [↓|▾] with two or more servers: set before it is placed. */
function fitServers(made: Layer, servers: PageServer[]): void {
  const split = splits.get(made);
  if (!split) return;
  const main = made.root.querySelector<HTMLButtonElement>("button.main")!;
  if (servers.length < 2) {
    if (split.box.isConnected) {
      made.root.append(main);
      split.box.remove();
    }
    return;
  }
  if (!split.box.isConnected) {
    split.row.append(main, split.more);
    split.box.append(split.row, split.list);
    made.root.append(split.box);
  }
  split.box.classList.toggle("touch", touchScreen());
  closeList(made, false);
}

function openList(made: Layer, byKey: boolean): void {
  const split = splits.get(made);
  if (!split) return;
  const servers = offer?.servers ?? [];
  split.list.replaceChildren(...servers.map((server) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "item";
    item.setAttribute("role", "menuitem");
    const dot = document.createElement("span");
    dot.className = server.reachable ? "dot" : "dot away";
    dot.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = server.name;
    item.append(dot, name);
    if (server.isDefault) {
      const star = glyphOf(STAR, true);
      star.setAttribute("aria-hidden", "false");
      star.setAttribute("role", "img");
      star.setAttribute("aria-label", message("serverDefault"));
      item.append(star);
    }
    if (!server.reachable) {
      item.setAttribute("aria-disabled", "true");
      item.title = message("serverUnreachable");
    }
    pressable(made, item);
    item.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      // As the ↓ itself: the person's own press, on the entry as drawn, the list open and still long enough.
      const person = genuine(made, item, event, true);
      made.pressedAt = -Infinity;
      pressedByTouch = event.detail !== 0 && made.pressedWith === "touch";
      if (person) split.send(server.id);
    });
    return item;
  }));
  split.box.classList.add("open");
  split.more.setAttribute("aria-expanded", "true");
  split.openedAt = performance.now();
  // The layer grew: it must stand still again before anything in it counts.
  settle(made);
  if (byKey) split.list.querySelector<HTMLButtonElement>('button.item:not([aria-disabled="true"])')?.focus({preventScroll: true});
}

function closeList(made: Layer, focusMore: boolean): void {
  const split = splits.get(made);
  if (!split) return;
  split.box.classList.remove("open");
  split.more.setAttribute("aria-expanded", "false");
  split.openedAt = Infinity;
  split.list.replaceChildren();
  if (focusMore) split.more.focus({preventScroll: true});
}

// ── the hover icon (B3) ────────────────────────────────────────────────────

let hover: Layer | null = null;
let hoverUrl = "";
let hoverRect: DOMRect | null = null;
let hoverAnchor: (() => DOMRect) | null = null;   // where the hovered link is drawn now
let hoverAt: DOMRect | null = null;               // ... and where it was when the icon was placed
let hideTimer = 0;

/** A pointer position and the path it was dispatched along, captured during dispatch
 * (``composedPath()`` is empty once dispatch has finished). ``page``: the page's address when the pointer
 * was there (a single-page site changes it in place). */
interface Pointer { clientX: number; clientY: number; path: EventTarget[]; at: number; page: string }
const pageAddress = () => location.href.split("#")[0]!;

function overHover(event: Pointer): boolean {
  return Boolean(hover && event.path.includes(hover.host));
}

/**
 * Where a link is drawn on the pointer's line: the union of its visible text
 * on that line (the glyphs, not the link's box, which a page may stretch
 * across a whole row), else its image, else its box.
 */
function renderedLine(anchor: HTMLAnchorElement, y: number): DOMRect {
  const pieces: DOMRect[] = [];
  const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    // Text the page hides (a screen-reader-only label, a collapsed part) is not where the link is drawn.
    const holder = node.parentElement as (Element & {checkVisibility?(options?: object): boolean}) | null;
    if (holder?.checkVisibility && !holder.checkVisibility({visibilityProperty: true, opacityProperty: true})) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) if (rect.width > 1 && rect.height > 1) pieces.push(rect);
  }
  // Its images and icons are drawn content too (a file icon before its name).
  for (const image of anchor.querySelectorAll("img, svg, picture, video")) {
    const shown = image as Element & {checkVisibility?(options?: object): boolean};
    if (shown.checkVisibility && !shown.checkVisibility({visibilityProperty: true, opacityProperty: true})) continue;
    const rect = image.getBoundingClientRect();
    if (rect.width > 1 && rect.height > 1) pieces.push(rect);
  }
  if (!pieces.length) return anchor.getBoundingClientRect();
  // The line under the pointer (a wrapped link has several), else the nearest one.
  const distance = (rect: DOMRect) => (y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0);
  const nearest = Math.min(...pieces.map(distance));
  const line = pieces.filter((rect) => distance(rect) === nearest);
  const top = Math.min(...line.map((rect) => rect.top)), bottom = Math.max(...line.map((rect) => rect.bottom));
  const left = Math.min(...line.map((rect) => rect.left)), right = Math.max(...line.map((rect) => rect.right));
  return new DOMRect(left, top, right - left, bottom - top);
}

/**
 * Whether a link gets the hover button: a download candidate, but not an
 * indexer's download link -- the indexer already draws its own download icon
 * in a dense row, and right-click (or a selection) sends it, captured
 * (operator, 2026-11-18).
 */
function hoverable(href: string, attributes?: {download?: boolean; type?: string}): boolean {
  return isDownloadCandidate(href, attributes) && !isIndexerLink(href);
}

/** A candidate under the pointer: its URL, where it is drawn, and how to find where it is drawn now. */
interface Found { url: string; rect: DOMRect; rtl: boolean; anchor: () => DOMRect }

function candidateAt(event: Pointer): Found | null {
  const anchor = event.path.find((node): node is HTMLAnchorElement =>
    node instanceof HTMLAnchorElement && Boolean(node.href));
  if (anchor) {
    if (!hoverable(anchor.href, {download: anchor.hasAttribute("download"), type: anchor.type})) return null;
    // Only on what the link draws (its text, or its image), not the rest of a box a
    // page stretches across a row (operator, 2026-11-18: along a release row the
    // icon stayed up), with a little slack, and the way across to the icon.
    const line = renderedLine(anchor, event.clientY);
    const rtl = getComputedStyle(anchor).direction === "rtl";
    const reach = GAP + BUTTON + SLACK;
    const left = line.left - (rtl ? reach : SLACK), right = line.right + (rtl ? SLACK : reach);
    if (event.clientX < left || event.clientX > right || event.clientY < line.top - SLACK || event.clientY > line.bottom + SLACK) {
      return null;
    }
    return {url: anchor.href, rect: line, rtl, anchor: () => anchor.getBoundingClientRect()};
  }
  // Plain text that is a URL, under the pointer.
  const caret = (document as Document & {caretPositionFromPoint?(x: number, y: number):
    {offsetNode: Node; offset: number} | null}).caretPositionFromPoint?.(event.clientX, event.clientY);
  const range = caret ? null : document.caretRangeFromPoint?.(event.clientX, event.clientY);
  const node = caret?.offsetNode ?? range?.startContainer;
  const offset = caret?.offset ?? range?.startOffset ?? 0;
  if (!node || node.nodeType !== Node.TEXT_NODE || node.parentElement?.closest("a, input, textarea")) return null;
  const found = urlAt(node.textContent ?? "", offset);
  if (!found || !hoverable(found.url)) return null;
  const span = document.createRange();
  span.setStart(node, found.start);
  span.setEnd(node, found.end);
  const rects = [...span.getClientRects()];
  const rect = rects.find((item) => event.clientY >= item.top && event.clientY <= item.bottom) ?? span.getBoundingClientRect();
  if (event.clientX < rect.left - 2 || event.clientX > rect.right + 2) return null;
  return {url: found.url, rect, rtl: getComputedStyle(node.parentElement!).direction === "rtl",
    anchor: () => span.getBoundingClientRect()};
}

function showHover(found: Found): void {
  hover ??= sendButton(message("hoverSend"), (server) => {
    void chrome.runtime.sendMessage({type: "dp-send", url: hoverUrl, ...(server ? {server} : {}), ...pressExtras()});
    withdraw(hover);
  });
  if (!hover.shown || hoverUrl !== found.url) fitServers(hover, offer?.servers ?? []);
  hoverUrl = found.url;
  hoverRect = found.rect;
  hoverAnchor = found.anchor;
  hoverAt = found.anchor();
  watch();
  // Beside the link's text, never over it, a constant GAP away: after it in
  // left-to-right text, before it in right-to-left.
  const left = found.rtl ? found.rect.left - BUTTON - GAP : found.rect.right + GAP;
  place(hover, left, found.rect.top + found.rect.height / 2 - BUTTON / 2);
}

function scheduleHide(event: Pointer): void {
  const near = hoverRect && event.clientX >= hoverRect.left - BUTTON - GAP - 4 && event.clientX <= hoverRect.right + BUTTON + GAP + 4
    && event.clientY >= hoverRect.top - 6 && event.clientY <= hoverRect.bottom + 6;
  if (near || overHover(event)) {
    clearTimeout(hideTimer);
    hideTimer = 0;
    return;
  }
  if (!hideTimer) hideTimer = window.setTimeout(() => { withdraw(hover); hoverRect = null; hideTimer = 0; }, HIDE_DELAY_MS);
}

// ── the video button (B4; spike S3's detector) ─────────────────────────────

let video: Layer | null = null;
let announced = false;

function shadowOf(element: Element): ShadowRoot | null {
  if (element.shadowRoot) return element.shadowRoot;
  // Only an HTML element can hold a shadow root; Chromium's chrome.dom lookup throws for any
  // other (an SVG icon over a video, as on KeepLinks), which stopped the video search there.
  if (!(element instanceof HTMLElement)) return null;
  const firefox = (element as Element & {openOrClosedShadowRoot?: ShadowRoot | null}).openOrClosedShadowRoot;
  if (firefox !== undefined) return firefox;
  const dom = (chrome as unknown as {dom?: {openOrClosedShadowRoot?(element: HTMLElement): ShadowRoot | null}}).dom;
  try {
    return dom?.openOrClosedShadowRoot?.(element) ?? null;
  } catch {
    return null;
  }
}

function videoAt(root: Document | ShadowRoot, x: number, y: number, depth = 0): HTMLVideoElement | null {
  for (const element of root.elementsFromPoint(x, y)) {
    if (element instanceof HTMLVideoElement) return element;
    const inner = shadowOf(element);
    if (inner && inner !== root && depth < 8) {
      const found = videoAt(inner, x, y, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function announceVideo(): void {
  if (announced) return;
  announced = true;
  void chrome.runtime.sendMessage({type: "dp-has-video"});
}

/**
 * A preview, not this page's video (operator, 2026-11-18: YouTube's home page
 * plays thumbnails inline): it sits inside a link, or the pointer over it is on
 * a link to another page. The video belongs to that link; this page's address
 * -- what the button sends -- is not it.
 */
function isPreview(element: HTMLVideoElement, event: Pointer): boolean {
  const here = location.href.split("#")[0];
  const elsewhere = (node: EventTarget | Element | null) => node instanceof HTMLAnchorElement && Boolean(node.href)
    && node.href.split("#")[0] !== here;
  if (elsewhere(element.closest("a[href]"))) return true;
  return event.path.some(elsewhere);
}

let videoBox: DOMRect | null = null;            // the frame the button stands beside
let videoElement: HTMLVideoElement | null = null;

/**
 * The video button stands outside the frame, a GAP to the right of its top
 * corner (operator, 2026-11-18: inside, it covered the picture). Fullscreen, or
 * with no room to the right of the frame, it is not drawn at all.
 */
function showVideo(element: HTMLVideoElement): void {
  const rect = element.getBoundingClientRect();
  const left = rect.right + GAP;
  if (document.fullscreenElement || left + BUTTON > innerWidth - 2) {
    withdraw(video);
    return;
  }
  video ??= sendButton(message("videoSend"), (server) => {
    // The frame's own address: the embed, or the page itself (S3) -- its CURRENT address: a
    // single-page site (YouTube) changes it in place, which the browser's own record of the
    // frame does not follow (2026-11-19: videos were sent as the site's home page).
    void chrome.runtime.sendMessage({type: "dp-send-video", url: location.href, ...(server ? {server} : {}), ...pressExtras()});
    withdraw(video);
  });
  if (!video.shown) fitServers(video, offer?.servers ?? []);
  videoBox = rect;
  videoElement = element;
  place(video, left, Math.max(rect.top, 2));
  watch();
}

/** Still with the video: on its frame, or crossing the gap to its button. */
function nearVideo(event: Pointer): boolean {
  if (!videoBox || !video?.shown) return false;
  return event.clientX >= videoBox.left && event.clientX <= videoBox.right + GAP + BUTTON + SLACK
    && event.clientY >= videoBox.top - SLACK && event.clientY <= videoBox.bottom + SLACK;
}

// ── pointer tracking ───────────────────────────────────────────────────────

let pending: Pointer | null = null;   // where it is, for the next frame
let waiting: Pointer | null = null;   // where it is, for the answer being waited for
let tracking = false;
/** How often the person has left the page (its window or tab): an answer asked for before then places nothing. */
let departures = 0;

/** Follows the pointer once it is known what may be offered: only its latest place, however many moves came
 * while the answer was awaited, and only while the pointer is still there (``withdrawPointerSurfaces``). */
async function track(event: Pointer): Promise<void> {
  waiting = event;
  if (tracking) return;
  tracking = true;
  try {
    const may = await mayOffer();
    const latest = waiting;
    waiting = null;
    if (!may.hover) withdraw(hover);
    if (!may.video) withdraw(video);
    if (latest && current(latest)) follow(latest, may);
  } finally {
    tracking = false;
  }
}

/** Whether what the pointer was on is still this page's: the same address, the element still in the page. */
function current(event: Pointer): boolean {
  const on = event.path[0];
  return event.page === pageAddress() && (!(on instanceof Node) || on.isConnected);
}

function follow(event: Pointer, may: Offer): void {
  if (!may.hover && !may.video) return;
  if (overHover(event) || (video && event.path.includes(video.host))) return;
  // A selection's batch button is up: it is the one offer, no single link's beside it (operator, 2026-11-18).
  const found = may.hover && !batch?.shown ? candidateAt(event) : null;
  if (found) {
    clearTimeout(hideTimer);
    hideTimer = 0;
    placing(event.at, () => showHover(found));
  } else {
    scheduleHide(event);
  }
  const under = may.video ? videoAt(document, event.clientX, event.clientY) : null;
  const element = under && !isPreview(under, event) ? under : null;
  if (element) {
    announceVideo();
    placing(event.at, () => showVideo(element));
  } else if (!nearVideo(event)) {
    withdraw(video);
  }
}

document.addEventListener("fullscreenchange", () => { if (document.fullscreenElement) withdraw(video); });

document.addEventListener("pointermove", (event) => {
  // Only the person's own pointer places a button (a page's synthetic events never do).
  if (!event.isTrusted) return;
  if (!pending) requestAnimationFrame(() => {
    const latest = pending;
    pending = null;
    if (latest) void track(latest);
  });
  pending = {clientX: event.clientX, clientY: event.clientY, path: event.composedPath(), at: performance.now(),
    page: pageAddress()};
}, {passive: true, capture: true});

// The icons follow the pointer; where it can no longer be followed -- the page
// scrolls under them, the pointer leaves the page or enters a frame, the
// window or tab goes away -- they go (operator, 2026-11-18).
function withdrawPointerSurfaces(): void {
  waiting = null;
  withdraw(hover);
  hoverRect = null;
  hoverAnchor = null;
  withdraw(video);
  clearTimeout(hideTimer);
  hideTimer = 0;
}
/** The pointer is not on the page any more: not even its last place, not yet looked at, counts. */
function pointerGone(): void {
  pending = null;
  withdrawPointerSurfaces();
}
/** The person left the page: everything goes, and what was still being asked places nothing. */
function pageLeft(): void {
  departures += 1;
  pointerGone();
  withdraw(batch);
}
addEventListener("scroll", withdrawPointerSurfaces, {passive: true, capture: true});
document.addEventListener("pointerout", (event) => { if (!event.relatedTarget) pointerGone(); }, {passive: true});
addEventListener("blur", pageLeft);
document.addEventListener("visibilitychange", () => { if (document.hidden) pageLeft(); });

// ── a selection of links (operator, 2026-11-18) ────────────────────────────
// Selected text holding links gets a send button at its end, with their count:
// the right-click "selection" item, for pages that block right-click. Shown
// for two or more links, or one that is a download or a magnet.

let batch: Layer | null = null;
let batchText = "";
let batchAt: DOMRect | null = null;   // where the selection's end was when the button was placed
let selectionTimer = 0;
/** The selection the person made (by their own pointer or keys), the only one offered again after a scroll or move. */
let chosenText = "";

/** Whether ``rect`` (of ``element``) is drawn and inside the window: only there can a button stand by it. */
function onScreen(rect: DOMRect, element: Element | null): boolean {
  const shown = element as (Element & {checkVisibility?(options?: object): boolean}) | null;
  if (shown?.checkVisibility && !shown.checkVisibility({visibilityProperty: true, opacityProperty: true})) return false;
  return rect.width > 1 && rect.height > 1 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
}

/**
 * Where a selection ends on screen: the last box of its last visible text.
 * (A range's own boxes include whole elements it spans -- a container, a
 * trailing block -- which are not where its text ends.)
 */
function selectionEnd(range: Range): {rect: DOMRect; holder: Element} | null {
  const root = range.commonAncestorContainer;
  const walker = document.createTreeWalker(root.nodeType === Node.TEXT_NODE ? root.parentNode! : root, NodeFilter.SHOW_TEXT);
  const piece = document.createRange();
  let found: {rect: DOMRect; holder: Element} | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (!range.intersectsNode(node) || !node.textContent?.trim() || !node.parentElement) continue;
    const holder = node.parentElement as Element & {checkVisibility?(options?: object): boolean};
    if (holder.checkVisibility && !holder.checkVisibility({visibilityProperty: true, opacityProperty: true})) continue;
    piece.selectNodeContents(node);
    if (node === range.startContainer) piece.setStart(node, range.startOffset);
    if (node === range.endContainer) piece.setEnd(node, range.endOffset);
    const boxes = [...piece.getClientRects()].filter((rect) => rect.width > 1 && rect.height > 1);
    if (boxes.length) found = {rect: boxes.at(-1)!, holder};
  }
  return found;
}

function selected(): {text: string; rect: DOMRect; rtl: boolean} | null {
  const field = document.activeElement;
  if ((field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) && field.selectionStart !== null
      && field.selectionEnd !== null && field.selectionEnd > field.selectionStart) {
    // A text box's selection has no boxes of its own: the button stands at the box's top end, while the box is on screen.
    const box = field.getBoundingClientRect();
    if (!onScreen(box, field)) return null;
    return {text: field.value.slice(field.selectionStart, field.selectionEnd),
      rect: new DOMRect(box.right - BUTTON - GAP, box.top + GAP, 0, BUTTON), rtl: false};
  }
  const chosen = getSelection();
  if (!chosen || chosen.isCollapsed || !chosen.rangeCount) return null;
  const end = selectionEnd(chosen.getRangeAt(chosen.rangeCount - 1));
  // Only where the selection's last visible text is drawn and in view (a page's hidden copy field, or an end scrolled away, offers nothing).
  if (!end || !onScreen(end.rect, end.holder)) return null;
  return {text: chosen.toString(), rect: end.rect, rtl: getComputedStyle(end.holder).direction === "rtl"};
}

/** Whether anything is selected at all, on screen or not (a text box's selection too). */
function anySelection(): boolean {
  const field = document.activeElement;
  if ((field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) && field.selectionStart !== null
      && field.selectionEnd !== null && field.selectionEnd > field.selectionStart) return true;
  const chosen = getSelection();
  return Boolean(chosen && !chosen.isCollapsed && chosen.rangeCount);
}

/**
 * The batch button for the selection: offered for one the person just made (``byPerson``), and
 * otherwise only again for that same one (after a scroll or a move) -- never for a selection a
 * page's script made on its own (1.0.8, WS-A3).
 */
async function offerSelection(byPerson: boolean, cause: number | null = null): Promise<void> {
  // Theirs is what is selected now, not what a page's script may have selected when the answer comes.
  const theirs = byPerson ? selected()?.text ?? null : null;
  const asked = departures;
  const may = await mayOffer();
  const found = may.hover ? selected() : null;
  const urls = found ? extractUrls(found.text) : [];
  const worth = urls.length >= 2 || urls.some((url) => /^magnet:\?/i.test(url) || isDownloadCandidate(url));
  if (!anySelection()) chosenText = "";
  if (found && worth && found.text === theirs) chosenText = found.text;
  if (!found || !worth || found.text !== chosenText || asked !== departures) {
    withdraw(batch);
    return;
  }
  batch ??= sendButton(message("selectionSend"), (server) => {
    void chrome.runtime.sendMessage({type: "dp-send-selection", text: batchText, ...(server ? {server} : {}), ...pressExtras()});
    withdraw(batch);
  });
  if (!batch.shown) fitServers(batch, may.servers);
  batchText = found.text;
  withdrawPointerSurfaces();   // the batch button stands alone
  const button = batch.root.querySelector<HTMLButtonElement>("button.main")!;
  button.classList.add("batch");
  let count = button.querySelector(".count");
  if (!count) {
    count = document.createElement("span");
    count.className = "count";
    count.setAttribute("aria-hidden", "true");
    button.append(count);
  }
  count.textContent = String(urls.length);
  const left = found.rtl ? found.rect.left - BUTTON - GAP : found.rect.right + GAP;
  placing(cause, () => place(batch!, left, found.rect.top + found.rect.height / 2 - BUTTON / 2));
  batchAt = found.rect;
  watch();
}

// A page's selection (selectionchange), and a text box's own (its select event,
// which a page's selectionchange need not report), settled for a moment. The
// browser reports a selection a page's script makes just as it does the person's,
// so it is the person's only when it follows their own pointer or keys.
let lastInput = -Infinity;
let selectionByPerson = false;
const input = (event: Event) => { if (event.isTrusted) lastInput = performance.now(); };
for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "keydown", "keyup", "touchstart", "touchend"]) {
  document.addEventListener(type, input, {passive: true, capture: true});
}
/** When the selection last changed, or the person's release or key that may have made it. */
let selectionAt = -Infinity;
function selectionChanged(event: Event): void {
  selectionAt = performance.now();
  const direct = event.type === "mouseup" || event.type === "keyup";
  selectionByPerson ||= event.isTrusted && (direct || performance.now() - lastInput < INPUT_WINDOW_MS);
  clearTimeout(selectionTimer);
  selectionTimer = window.setTimeout(() => {
    const byPerson = selectionByPerson;
    selectionByPerson = false;
    void offerSelection(byPerson, selectionAt);
  }, 250);
}
document.addEventListener("selectionchange", selectionChanged);
document.addEventListener("select", selectionChanged, {capture: true});
document.addEventListener("mouseup", selectionChanged, {passive: true, capture: true});
document.addEventListener("keyup", selectionChanged, {passive: true, capture: true});
// Scrolling moves the selection under a button fixed to the window: it goes at
// once, and comes back where the selection's end now is once scrolling settles.
let scrollTimer = 0;
addEventListener("scroll", () => {
  withdraw(batch);
  clearTimeout(scrollTimer);
  scrollTimer = window.setTimeout(() => void offerSelection(false), 200);
}, {passive: true, capture: true});

// ── keeping the icons on what they belong to ───────────────────────────────
// A page can move its content without a scroll event reaching the extension
// (its own scroller, a smooth-scroll script, a transform). So while an icon is
// shown, each frame looks at where its link or selection is drawn now: moved,
// the icon goes at once (the selection's comes back where it settles).

let watching = false;
const moved = (a: DOMRect | null, b: DOMRect | null) =>
  !a || !b || Math.abs(a.left - b.left) > 1 || Math.abs(a.top - b.top) > 1 || Math.abs(a.width - b.width) > 1;

function watch(): void {
  if (watching) return;
  watching = true;
  const look = () => {
    // Where each button is drawn, every frame: moved (by anything), it must stand still again before a press counts.
    for (const made of [hover, batch, video]) if (made?.shown) settle(made);
    // Where the browser can't say a button is covered: anything of the page's in the top layer, and the buttons go.
    if (!seesCover && (hover?.shown || batch?.shown || video?.shown) && pageTopLayerOpen()) {
      withdrawPointerSurfaces();
      withdraw(batch);
    }
    const hoverShown = Boolean(hover?.shown);
    const batchShown = Boolean(batch?.shown);
    if (hoverShown && hoverAnchor && moved(hoverAnchor(), hoverAt)) withdrawPointerSurfaces();
    if (video?.shown && (!videoElement || moved(videoElement.getBoundingClientRect(), videoBox))) withdraw(video);
    if (batchShown && moved(selected()?.rect ?? null, batchAt)) {
      withdraw(batch);
      clearTimeout(scrollTimer);
      scrollTimer = window.setTimeout(() => void offerSelection(false), 200);
    }
    if (hover?.shown || batch?.shown || video?.shown) requestAnimationFrame(look);
    else watching = false;
  };
  requestAnimationFrame(look);
}

// A page with a video shows the URL-bar icon in Firefox even before a hover.
setTimeout(() => {
  // Only a video that is this page's own: shown, player-sized, not inside a link (a preview).
  const own = [...document.querySelectorAll("video")].some((element) => {
    const shown = element as HTMLVideoElement & {checkVisibility?(options?: object): boolean};
    const box = element.getBoundingClientRect();
    return (!shown.checkVisibility || shown.checkVisibility({visibilityProperty: true}))
      && box.width >= 320 && box.height >= 180 && !element.closest("a[href]");
  });
  if (own) void mayOffer().then((may) => may.video && announceVideo());
}, 1500);

// ── the toast (B6) ─────────────────────────────────────────────────────────

let toast: Layer | null = null;
let toastTimer = 0;

chrome.runtime.onMessage.addListener((request: {type?: string; text?: string; ok?: boolean}, sender) => {
  if (sender.id !== chrome.runtime.id || request.type !== "dp-toast") return;
  toast ??= layer();
  toast.root.querySelector(".toast")?.remove();
  const box = document.createElement("div");
  box.className = request.ok ? "toast" : "toast error";
  box.setAttribute("role", request.ok ? "status" : "alert");
  box.textContent = String(request.text ?? "");
  box.addEventListener("click", () => withdraw(toast));
  toast.root.append(box);
  stand(toast, {right: "16px", bottom: "16px", left: "auto", top: "auto"});
  reveal(toast);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => withdraw(toast), TOAST_MS + 300);
});
