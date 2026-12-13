// SPDX-License-Identifier: GPL-2.0-or-later
// A playlist's choice of videos (B3-3, operator 2026-12-12). DownloadPulse holds a playlist sent from
// this browser at its own Select entries until its person chooses. This shows that same choice in
// DownloadPulse's own small window (the confirm window's shell, src/confirm) and answers it through the
// browser API, within its boundaries: only this browser's own job; only DownloadPulse's own entries,
// by their own ids; answered only where DownloadPulse says this browser may (``decidable``), committed
// there exactly as the dialog's Confirm. Cancel Transfer is the job's own Remove. Closing the window
// decides nothing: the job keeps waiting, and its row opens the choice again.

import {appearanceFor, serverAppearances, type Appearance} from "../shared/appearance";
import {servers, token} from "../shared/connection";
import {chooseEntries, readSelection, withdrawJob, type Selection} from "../shared/server";
import {forgetSentKey} from "./sent-keys";

export interface ChoiceQuestion { selection: Selection; appearance: Appearance | null; to?: string;
  toLook?: Appearance | null }

interface Open { server: string; job: string; question: ChoiceQuestion; windowId?: number; viewTabId?: number }

const open = new Map<string, Open>();

/** Open the job's choice, or bring its window forward; ``false`` when nothing is waiting to be chosen. */
export async function openChoice(server: string, job: string): Promise<boolean> {
  for (const entry of open.values()) {
    if (entry.server === server && entry.job === job) {
      if (entry.windowId !== undefined) await chrome.windows.update(entry.windowId, {focused: true}).catch(() => undefined);
      return true;
    }
  }
  const browserToken = await token(server);
  if (!browserToken) return false;
  const selection = await readSelection(server, browserToken, job).catch(() => null);
  if (!selection?.awaiting) return false;
  const saved = await servers();
  const name = saved.length > 1 ? saved.find((item) => item.server === server)?.name : undefined;
  const question: ChoiceQuestion = {selection, appearance: await appearanceFor(server),
    ...(name ? {to: name, toLook: (await serverAppearances())[server] ?? null} : {})};
  const id = crypto.randomUUID();
  open.set(id, {server, job, question});
  const url = chrome.runtime.getURL(`confirm/choose.html?id=${id}`);
  try {
    if (chrome.windows?.create) {
      const made = await chrome.windows.create({url, type: "popup", width: 420, height: 360, focused: true});
      const entry = open.get(id);
      if (entry && made?.id !== undefined) entry.windowId = made.id;
    } else {
      const made = await chrome.tabs.create({url, active: true});
      const entry = open.get(id);
      if (entry && made?.id !== undefined) entry.viewTabId = made.id;
    }
  } catch {
    open.delete(id);
    return false;
  }
  return true;
}

/** The window asks for its question. */
export function choiceShown(id: string): ChoiceQuestion | null {
  return open.get(id)?.question ?? null;
}

/**
 * The window's answer: ``{action: "confirm", entryIds}`` (only entries DownloadPulse offered), or
 * ``{action: "cancel"}`` (Cancel Transfer: the job's Remove). Answers ``"chosen"`` / ``"cancelled"``
 * and closes the window, or DownloadPulse's refusal code, the window staying open to say it.
 */
export async function choiceAnswered(id: string, answer: unknown): Promise<string> {
  const entry = open.get(id);
  if (!entry || !answer || typeof answer !== "object") return "failed";
  const browserToken = await token(entry.server);
  if (!browserToken) return "not_connected";
  const {action, entryIds} = answer as {action?: unknown; entryIds?: unknown};
  let outcome = "failed";
  try {
    if (action === "cancel") {
      await withdrawJob(entry.server, browserToken, entry.job);
      await forgetSentKey(entry.job);
      outcome = "cancelled";
    } else if (action === "confirm" && Array.isArray(entryIds) && entryIds.length) {
      const offered = new Set(entry.question.selection.entries.map((item) => item.entry_id));
      if (!entryIds.every((item) => typeof item === "string" && offered.has(item))) return "invalid_request";
      outcome = await chooseEntries(entry.server, browserToken, entry.job, entry.question.selection.manifest_id,
        entryIds as string[]);
    }
  } catch {
    return "failed";
  }
  // Decided (here, or already in DownloadPulse): nothing is left to choose, so the window goes.
  if (outcome === "chosen" || outcome === "cancelled" || outcome === "selection_not_pending") await close(id);
  return outcome;
}

async function close(id: string): Promise<void> {
  const entry = open.get(id);
  open.delete(id);
  try {
    if (entry?.windowId !== undefined) await chrome.windows.remove(entry.windowId);
    else if (entry?.viewTabId !== undefined) await chrome.tabs.remove(entry.viewTabId);
  } catch {
    // already closed
  }
}

chrome.windows?.onRemoved?.addListener((windowId) => {
  for (const [id, entry] of open) if (entry.windowId === windowId) open.delete(id);
});
chrome.tabs?.onRemoved?.addListener((tabId) => {
  for (const [id, entry] of open) if (entry.viewTabId === tabId) open.delete(id);
});
