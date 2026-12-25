// SPDX-License-Identifier: GPL-2.0-or-later
// The order of this browser's own downloads in DownloadPulse's queue (1.0.16, WS2.2). DownloadPulse's queue
// is the one order: it says which of this browser's downloads its person may place, in that order, and
// takes a new order of exactly those, within the places they already hold there -- every other download
// keeps its place. The popup asks for it again after a refused move and at each of its refreshes, so a
// change made elsewhere is shown too. What DownloadPulse last said is kept (``queueShown``, session state):
// it is what the popup's list is placed by, from its first drawing on, and the order a removed connection's
// history keeps (history.ts). It only places rows: a move still names the order it was made from, and
// DownloadPulse judges that. Only DownloadPulse's own answer replaces it -- a read that failed, or was not
// asked because nothing says yet whether it offers one, leaves it -- and only the newest one: an answer
// overtaken by a later read's or by an accepted move writes nothing. Kept only while the connection the
// request was made with is still the one connected (``whileConnectedWith``): an answer arriving after that
// connection was removed, or replaced by another at the same address, writes nothing. "Newest" is the request made
// last, which is not always DownloadPulse's latest state (docs/PLAN.md 3.5, known limit).

import {keptCapabilities, token, whileConnectedWith} from "../shared/connection";
import {stateKey} from "../shared/server-state";
import {readQueue, reorderQueue} from "../shared/server";

// Requests in the order they were made; per server, the newest whose answer was kept. In memory alone: a
// background started again has no request on its way.
let made = 0;
const reads = new Map<string, number>(), moves = new Map<string, number>();

/** ``jobs`` kept as ``server``'s order, asked for with ``browserToken`` and, by ``newest``, not overtaken since. */
async function keep(server: string, browserToken: string, jobs: readonly string[], newest: () => boolean): Promise<void> {
  const key = stateKey(server, "queueShown");
  await whileConnectedWith(server, browserToken, async () => {
    if (!newest()) return;
    const kept = (await chrome.storage.session.get(key))[key];
    if (JSON.stringify(kept) !== JSON.stringify(jobs)) await chrome.storage.session.set({[key]: jobs});
  });
}

/**
 * ``server``'s movable downloads, first first, as it says now ([] from a DownloadPulse that doesn't offer
 * it); ``null`` where nothing says yet whether it does. Rejects when it could not be read.
 */
export async function queueOrder(server: string): Promise<string[] | null> {
  const browserToken = await token(server);
  const offered = (await keptCapabilities(server))?.queueOrder;
  if (!browserToken || offered === undefined) return null;
  const turn = ++made;
  const jobs = offered ? await readQueue(server, browserToken) : [];
  await keep(server, browserToken, jobs, () => {
    if (turn < (reads.get(server) ?? 0)) return false;
    reads.set(server, turn);
    return true;
  });
  return jobs;
}

/** Place them in ``order`` (``expected``: the order shown): the order now, or ``null`` when it moved since. */
export async function rearrange(server: string, order: unknown[], expected: unknown[]): Promise<string[] | null> {
  const browserToken = await token(server);
  if (!browserToken || !order.every((item) => typeof item === "string") || !expected.every((item) => typeof item === "string")) {
    return null;
  }
  const turn = ++made;
  const now = await reorderQueue(server, browserToken, order as string[], expected as string[]);
  // Refused (moved since): the popup asks for the order again (``queueOrder``), and that is what it shows.
  if (now) {
    await keep(server, browserToken, now, () => {
      if (turn < (moves.get(server) ?? 0)) return false;
      moves.set(server, turn);
      // Every read already on its way may have been answered before this move.
      reads.set(server, ++made);
      return true;
    });
  }
  return now;
}
