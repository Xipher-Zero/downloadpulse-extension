// SPDX-License-Identifier: GPL-2.0-or-later
// A removed connection's sent-download history (1.0.19, H): what its list showed when the
// connection was removed (Disconnect, a revoked token, connecting again), kept dormant in
// storage.local and shown again -- as history, never as live -- once the same DownloadPulse is
// connected again with the same account.
//
// What links the two connections (operator decision, 2026-12-16): the same server address and the
// same account name, after a successful connection. DownloadPulse names no installation to a
// browser, and each connection reads only its own downloads (a new connection is a new client
// there), so a restored row is never asked about, polled, notified or controlled: it says what it
// last was, and only Remove from list (or Clear, once finished) takes it away.
//
// Kept per row: the job's ID and change cursor, when it was sent, its name(s) and its last phase --
// never its source, its link, cookies, sign-in material, figures or anything of the connection's
// authority (the token, its identity proof and trust go exactly as before).

import {stateKey} from "./server-state";
import {isCleared} from "./cleared";
import {unsettled, type Job} from "./server";
import {MAX_SERVERS} from "./servers";

/** A restored row: the listing's own shape, reduced to what history keeps. */
export type HistoryRow = Pick<Job, "id" | "cursor" | "submitted_at" | "display_name" | "name" | "phase">;

interface Kept { server: string; account: string; at: number; rows: HistoryRow[] }

const PREFIX = "history@";
/** The list's own bound (background/monitor.ts ``KEEP``). */
const KEEP = 100;

/** One instance's history: the server and the account it was connected with (each its own, H2). */
export const historyKey = (server: string, account: string): string => `${PREFIX}${server}#${encodeURIComponent(account)}`;

function reduced(job: HistoryRow): HistoryRow {
  return {id: job.id, cursor: job.cursor, submitted_at: job.submitted_at ?? null, display_name: job.display_name,
    name: job.name ?? null, phase: job.phase};
}

function wellFormed(value: unknown): Kept | null {
  const kept = value as Partial<Kept> | null;
  return kept && typeof kept === "object" && typeof kept.server === "string" && typeof kept.account === "string"
    && typeof kept.at === "number" && Array.isArray(kept.rows) ? kept as Kept : null;
}

/**
 * ``server``'s connection (signed in as ``account``) is being removed: the rows its list shows now --
 * its listed downloads less those cleared, and any history it was showing -- are kept, newest first,
 * within the list's bound. Removed again before being restored, the rows kept then are kept still
 * (with whatever the person removed from the list gone). Another account's history at the same
 * server is its own, and untouched. Only ``MAX_SERVERS`` removed connections keep a history: the
 * oldest removed goes first. Called by the connection owner, in turn with every
 * connection change (connection.ts ``forget``).
 */
export async function retainHistory(server: string, account: string): Promise<void> {
  const jobsKey = stateKey(server, "jobs");
  const clearedKey = stateKey(server, "jobsCleared");
  const listed = ((await chrome.storage.session.get(jobsKey))[jobsKey] ?? {}) as Record<string, Job>;
  const cleared = ((await chrome.storage.local.get(clearedKey))[clearedKey] ?? {}) as Record<string, number>;
  const key = historyKey(server, account);
  const before = wellFormed((await chrome.storage.local.get(key))[key]);
  // A cleared download stays off (cleared.ts): a settled one cleared at its cursor, or later.
  const shown = Object.values(listed)
    .filter((job) => !(job.phase === "withdrawn" && job.reason === "handed_off"))
    .filter((job) => !isCleared(cleared, job, !unsettled(job)))
    .sort((a, b) => b.cursor - a.cursor).map(reduced);
  const seen = new Set(shown.map((row) => row.id));
  const earlier = before ? before.rows.filter((row) => !seen.has(row.id)) : [];
  const rows = [...shown, ...earlier].slice(0, KEEP);
  const others = await everyKept();
  if (!rows.length) {
    await chrome.storage.local.remove(key);
    return;
  }
  // The bound on removed connections: this one, and the most recently removed others.
  const stale = Object.entries(others).filter(([other]) => other !== key)
    .sort(([, a], [, b]) => b.at - a.at).slice(MAX_SERVERS - 1).map(([other]) => other);
  if (stale.length) await chrome.storage.local.remove(stale);
  await chrome.storage.local.set({[key]: {server, account, at: Date.now(), rows} satisfies Kept});
}

async function everyKept(): Promise<Record<string, Kept>> {
  const all = await chrome.storage.local.get(null);
  const kept: Record<string, Kept> = {};
  for (const [key, value] of Object.entries(all)) {
    const found = key.startsWith(PREFIX) ? wellFormed(value) : null;
    if (found) kept[key] = found;
  }
  return kept;
}

/**
 * The history each connected server shows: its kept rows, only where the server is connected now
 * with the same account name it had (``accounts``: server -> account, the saved connections). A
 * server not connected, or connected with another account, shows none (its history stays dormant).
 */
export async function shownHistory(accounts: Record<string, string>): Promise<Record<string, HistoryRow[]>> {
  const servers = Object.keys(accounts);
  if (!servers.length) return {};
  const stored = await chrome.storage.local.get(servers.map((server) => historyKey(server, accounts[server]!)));
  const shown: Record<string, HistoryRow[]> = {};
  for (const server of servers) {
    const kept = wellFormed(stored[historyKey(server, accounts[server]!)]);
    if (kept && kept.server === server && kept.account === accounts[server]) shown[server] = kept.rows;
  }
  return shown;
}

/**
 * These restored rows leave the list (Remove from list, or Clear): gone from history for good.
 * The background only (``dp-history-drop``), in turn with every connection change
 * (connection.ts ``historyDropped``), as cleared.ts's writes are.
 */
export async function dropHistory(server: string, account: string, ids: readonly string[]): Promise<void> {
  const key = historyKey(server, account);
  const kept = wellFormed((await chrome.storage.local.get(key))[key]);
  if (!kept) return;
  const gone = new Set(ids);
  const rows = kept.rows.filter((row) => !gone.has(row.id));
  if (rows.length) await chrome.storage.local.set({[key]: {...kept, rows}});
  else await chrome.storage.local.remove(key);
}
