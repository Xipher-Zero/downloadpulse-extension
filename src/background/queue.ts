// SPDX-License-Identifier: GPL-2.0-or-later
// The order of this browser's own downloads in DownloadPulse's queue (1.0.16, WS2.2). DownloadPulse's queue
// is the one order: it says which of this browser's downloads its person may place, in that order, and
// takes a new order of exactly those, within the places they already hold there -- every other download
// keeps its place. Nothing is kept here: the popup shows what DownloadPulse says, read again after a move
// and at each of its refreshes, so a change made elsewhere is shown too.

import {keptCapabilities, token} from "../shared/connection";
import {readQueue, reorderQueue} from "../shared/server";

/** ``server``'s movable downloads, first first ([] from a DownloadPulse that doesn't offer it). */
export async function queueOrder(server: string): Promise<string[]> {
  const browserToken = await token(server);
  if (!browserToken || !(await keptCapabilities(server))?.queueOrder) return [];
  return await readQueue(server, browserToken);
}

/** Place them in ``order`` (``expected``: the order shown): the order now, or ``null`` when it moved since. */
export async function rearrange(server: string, order: unknown[], expected: unknown[]): Promise<string[] | null> {
  const browserToken = await token(server);
  if (!browserToken || !order.every((item) => typeof item === "string") || !expected.every((item) => typeof item === "string")) {
    return null;
  }
  return await reorderQueue(server, browserToken, order as string[], expected as string[]);
}
