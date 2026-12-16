// SPDX-License-Identifier: GPL-2.0-or-later
// The order the popup's list presents (the one owner of it): the popup draws it, and a removed
// connection's history keeps it (history.ts), so what comes back is what was shown.
//
// * One server: its downloads in its change order (newest change first), as 1.0.7; two or more:
//   newest sent first (servers' change cursors are their own), WS-X1.
// * A server's restored history (history.ts) keeps the order it was kept in: after its own
//   downloads (one server), or merged among the others by when sent (two or more) without ever
//   being re-sorted among itself.
// * Each server's movable downloads in DownloadPulse's queue order, within the places their rows
//   hold (1.0.16, WS2.2): DownloadPulse's queue is the one order; every other row keeps its place.
//   A restored row is never placed by a queue (it is history: display only).

/** A row of the list: the download (its ID, change cursor, when sent), its server, and whether restored. */
export interface Placed {
  job: {id: string; cursor: number; submitted_at?: string | null};
  server: string;
  history?: true;
}

const sent = (entry: Placed): number => Date.parse(entry.job.submitted_at ?? "") || 0;

/** Two or more servers: newest sent first; on a tie a server's own download before history, then by change. */
const bySent = (a: Placed, b: Placed): number =>
  sent(b) - sent(a) || Number(Boolean(a.history)) - Number(Boolean(b.history)) || b.job.cursor - a.job.cursor;

/**
 * The list before any queue order: ``entries`` are the servers' own downloads and their restored
 * history, each server's history in its kept order; ``servers`` how many servers the list shows.
 */
export function listOrder<T extends Placed>(entries: readonly T[], servers: number): T[] {
  const live = entries.filter((entry) => !entry.history);
  const restored = entries.filter((entry) => entry.history);
  if (servers < 2) return [...live.sort((a, b) => b.job.cursor - a.job.cursor), ...restored];
  // Each server's history is one kept sequence; merged with the sorted downloads by when sent, so
  // no sequence is reordered (a tie goes to the earlier sequence, as a stable sort of them would).
  const sequences: T[][] = [live.sort(bySent)];
  for (const server of new Set(restored.map((entry) => entry.server))) {
    sequences.push(restored.filter((entry) => entry.server === server));
  }
  const merged: T[] = [];
  const at = sequences.map(() => 0);
  for (;;) {
    let pick = -1;
    sequences.forEach((sequence, index) => {
      const head = sequence[at[index]!];
      if (head && (pick < 0 || bySent(head, sequences[pick]![at[pick]!]!) < 0)) pick = index;
    });
    if (pick < 0) return merged;
    merged.push(sequences[pick]![at[pick]!++]!);
  }
}

/**
 * Each server's movable downloads in its queue order (``queues``: server -> movable IDs, first
 * first, as DownloadPulse last said), within the places their rows hold; every other row keeps its place.
 */
export function queuePlaced<T extends Placed>(entries: readonly T[], queues: Record<string, readonly string[] | undefined>): T[] {
  const placed = entries.slice();
  for (const [server, order] of Object.entries(queues)) {
    if (!order?.length) continue;
    const rank = new Map(order.map((id, index) => [id, index]));
    const at = placed.flatMap((entry, index) =>
      (entry.server === server && !entry.history && rank.has(entry.job.id) ? [index] : []));
    const ordered = at.map((index) => placed[index]!).sort((a, b) => rank.get(a.job.id)! - rank.get(b.job.id)!);
    at.forEach((index, n) => { placed[index] = ordered[n]!; });
  }
  return placed;
}
