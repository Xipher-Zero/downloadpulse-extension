// SPDX-License-Identifier: GPL-2.0-or-later
// What the person took off this browser's list (Clear, Remove from list), per
// server: job id -> its change cursor then. Kept in storage.local (1.0.13):
// in storage.session it went with every browser restart or extension reload,
// and the monitor, reading the list again from the start, listed every
// cleared download again. A cleared download comes back only when it is
// active again in DownloadPulse (a retry) or sent again from this browser;
// a settled one that merely changes (renamed, a later status) stays off.
//
// One writer (1.0.15, audit R2-D1): the background. The popup only asks it
// (``markCleared``), and the background writes while the server is still
// connected with the token it holds, in turn with every connection change
// (``whileConnectedWith``), as the monitor's ``unmarkCleared`` and a send's
// re-listing do. A popup still drawing a server that was just disconnected
// therefore never writes that server's list back after it was deleted.

import {stateKey} from "./server-state";

export type Cleared = Record<string, number>;

/** The most kept per server: the newest (the list itself shows 100). */
const KEEP = 500;

export const clearedKey = (server: string): string => stateKey(server, "jobsCleared");

/** Each of ``servers``' cleared downloads. */
export async function clearedFor(servers: readonly string[]): Promise<Record<string, Cleared>> {
  if (!servers.length) return {};
  const stored = await chrome.storage.local.get(servers.map(clearedKey));
  return Object.fromEntries(servers.map((server) => [server, (stored[clearedKey(server)] ?? {}) as Cleared]));
}

/** Whether a download stays off the list: cleared, and not active again since. */
export const isCleared = (cleared: Cleared, job: {id: string; cursor: number}, settled: boolean): boolean =>
  job.id in cleared && (settled || job.cursor <= cleared[job.id]!);

const trimmed = (cleared: Cleared): Cleared =>
  Object.fromEntries(Object.entries(cleared).sort((a, b) => b[1] - a[1]).slice(0, KEEP));

export type ClearedEntry = {server: string; id: string; cursor: number};

/**
 * The popup's Clear and Remove from list: these downloads leave the list, written by the
 * background (``dp-mark-cleared``), and answered once written (or refused: not connected).
 */
export async function markCleared(entries: readonly ClearedEntry[]): Promise<void> {
  await chrome.runtime.sendMessage({type: "dp-mark-cleared", entries});
}

/**
 * These downloads leave the list (each at its cursor now). The background only, under
 * ``whileConnectedWith`` (background/monitor.ts ``keepCleared``).
 */
export async function writeCleared(entries: readonly ClearedEntry[]): Promise<void> {
  const all = await clearedFor([...new Set(entries.map((entry) => entry.server))]);
  for (const {server, id, cursor} of entries) all[server]![id] = cursor;
  await chrome.storage.local.set(Object.fromEntries(Object.entries(all).map(([server, cleared]) => [clearedKey(server), trimmed(cleared)])));
}

/** These downloads are listed again (sent again, or active again in DownloadPulse). The background only, under ``whileConnectedWith``. */
export async function unmarkCleared(server: string, ids: readonly string[]): Promise<void> {
  const cleared = (await clearedFor([server]))[server]!;
  const gone = ids.filter((id) => id in cleared);
  if (!gone.length) return;
  for (const id of gone) delete cleared[id];
  await chrome.storage.local.set({[clearedKey(server)]: cleared});
}

/** ``server`` disconnected: what was cleared for it goes too. */
export const forgetCleared = (server: string): Promise<void> => chrome.storage.local.remove(clearedKey(server));
