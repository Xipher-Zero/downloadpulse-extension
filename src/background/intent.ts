// SPDX-License-Identifier: GPL-2.0-or-later
// What sending links means, asked once before anything is sent (Tyler second pass, WS3): for each
// link that opens one video inside its playlist, which to download (Single video, the default, or
// Entire playlist); then, wherever the send has more than one item or acquires a playlist, how to
// group it (Grouped transfer, the default, or Individual transfers). One question in
// DownloadPulse's own small window (the confirm window's shell, src/confirm), one final Add
// Downloads. Only a DownloadPulse that says it asks (capabilities.submission_intent) is ever asked
// about: without it, links go exactly as before.
//
// The answer is awaited here, in memory: the window keeps this background awake while it is open
// (it says it is still there), and if the background was stopped regardless, its answer finds
// nothing waiting -- nothing is sent, never anything other than what was chosen.

import type {Appearance} from "../shared/appearance";
import type {LinksIntent} from "../shared/server";

export interface IntentAnswer { scopes: Record<string, "item" | "collection">; grouping: "grouped" | "individual" }

/** What the window shows: the links, which of them ask what, and how many items there are. */
/** ``appearance``: the theme of the server it sends to, the window is drawn in (DP modal standard). */
/** ``toLook``: that server's own appearance, its icon on the "Sent to" line (none: its name alone). */
export interface IntentQuestion { links: string[]; intent: LinksIntent; to?: string; appearance?: Appearance | null;
  toLook?: Appearance | null }

interface Waiting { question: IntentQuestion; resolve: (answer: IntentAnswer | null) => void; windowId?: number; viewTabId?: number }

const waiting = new Map<string, Waiting>();

/** Whether ``intent`` asks the person anything at all (one ordinary link asks nothing). */
export function asks(intent: LinksIntent | null): intent is LinksIntent {
  return Boolean(intent && (intent.members > 1 || intent.scoped.length || intent.collections.length));
}

/** Ask, and settle to the person's answer, or ``null`` when they cancelled or closed the window. */
export async function askIntent(question: IntentQuestion): Promise<IntentAnswer | null> {
  const id = crypto.randomUUID();
  const answered = new Promise<IntentAnswer | null>((resolve) => waiting.set(id, {question, resolve}));
  const url = chrome.runtime.getURL(`confirm/intent.html?id=${id}`);
  try {
    if (chrome.windows?.create) {
      const made = await chrome.windows.create({url, type: "popup", width: 420, height: 360, focused: true});
      const entry = waiting.get(id);
      if (entry && made?.id !== undefined) entry.windowId = made.id;
    } else {
      const made = await chrome.tabs.create({url, active: true});
      const entry = waiting.get(id);
      if (entry && made?.id !== undefined) entry.viewTabId = made.id;
    }
  } catch {
    settle(id, null);
  }
  return answered;
}

/** The window asks for its question. */
export function intentShown(id: string): IntentQuestion | null {
  return waiting.get(id)?.question ?? null;
}

/** The window answered (Add Downloads, or Cancel): settled once, and the window closed. */
export async function intentAnswered(id: string, answer: unknown): Promise<void> {
  const entry = waiting.get(id);
  if (!entry) return;
  settle(id, valid(answer, entry.question));
  try {
    if (entry.windowId !== undefined) await chrome.windows.remove(entry.windowId);
    else if (entry.viewTabId !== undefined) await chrome.tabs.remove(entry.viewTabId);
  } catch {
    // already closed
  }
}

function settle(id: string, answer: IntentAnswer | null): void {
  const entry = waiting.get(id);
  if (!entry) return;
  waiting.delete(id);
  entry.resolve(answer);
}

/** Only an answer to what was asked: a scope for exactly the links that ask one, and a grouping. */
function valid(answer: unknown, question: IntentQuestion): IntentAnswer | null {
  if (!answer || typeof answer !== "object") return null;
  const {scopes, grouping} = answer as {scopes?: unknown; grouping?: unknown};
  if (grouping !== "grouped" && grouping !== "individual") return null;
  const asked = question.intent.scoped.map((index) => question.links[index]!);
  const given = (scopes && typeof scopes === "object" ? scopes : {}) as Record<string, unknown>;
  if (Object.keys(given).length !== asked.length) return null;
  const chosen: Record<string, "item" | "collection"> = {};
  for (const link of asked) {
    const scope = given[link];
    if (scope !== "item" && scope !== "collection") return null;
    chosen[link] = scope;
  }
  return {scopes: chosen, grouping};
}

// A window closed without an answer: nothing is sent.
chrome.windows?.onRemoved?.addListener((windowId) => {
  for (const [id, entry] of waiting) if (entry.windowId === windowId) settle(id, null);
});
chrome.tabs?.onRemoved?.addListener((tabId) => {
  for (const [id, entry] of waiting) if (entry.viewTabId === tabId) settle(id, null);
});
