// SPDX-License-Identifier: GPL-2.0-or-later
// The order of this browser's own downloads in DownloadPulse's queue (1.0.16, WS2.2). DownloadPulse's queue
// is the one order: it says which of this browser's downloads its person may place, in that order, and
// takes a new order of exactly those, within the places they already hold there -- every other download
// keeps its place. The popup shows what DownloadPulse says, read again after a move and at each of its
// refreshes, so a change made elsewhere is shown too. Each answer given the popup is noted
// (``queueShown``, session state) only as what its list was shown -- the order a removed connection's
// history keeps (history.ts) -- and is never read back as the order. Noted only while the connection
// the request was made with is still the one connected (``whileConnectedWith``): an answer arriving
// after that connection was removed, or replaced by another at the same address, writes nothing.

import {keptCapabilities, token, whileConnectedWith} from "../shared/connection";
import {stateKey} from "../shared/server-state";
import {readQueue, reorderQueue} from "../shared/server";

/** The order the popup was last given for ``server`` (what its list showed; [] for none), read with ``browserToken``. */
async function shown(server: string, browserToken: string, jobs: readonly string[]): Promise<void> {
  await whileConnectedWith(server, browserToken, () => chrome.storage.session.set({[stateKey(server, "queueShown")]: jobs}));
}

/**
 * ``server``'s movable downloads, first first ([] from a DownloadPulse that doesn't offer it). Only
 * DownloadPulse's own answer is noted: a read that failed (a revoked token, say) says no order, so the
 * order last given stays the one noted.
 */
export async function queueOrder(server: string): Promise<string[]> {
  const browserToken = await token(server);
  if (!browserToken) return [];
  const jobs = (await keptCapabilities(server))?.queueOrder ? await readQueue(server, browserToken) : [];
  await shown(server, browserToken, jobs);
  return jobs;
}

/** Place them in ``order`` (``expected``: the order shown): the order now, or ``null`` when it moved since. */
export async function rearrange(server: string, order: unknown[], expected: unknown[]): Promise<string[] | null> {
  const browserToken = await token(server);
  if (!browserToken || !order.every((item) => typeof item === "string") || !expected.every((item) => typeof item === "string")) {
    return null;
  }
  const now = await reorderQueue(server, browserToken, order as string[], expected as string[]);
  // Refused (moved since): the popup reads the order again (``queueOrder``), and that is what it shows.
  if (now) await shown(server, browserToken, now);
  return now;
}
