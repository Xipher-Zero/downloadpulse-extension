// SPDX-License-Identifier: GPL-2.0-or-later
// What the popup asks the background to change about the saved connections (AUDIT-1.0.20 R2-D2). The
// background is their one writer (connection.ts), so its changes and the popup's take turns, and a popup
// that closes interrupts none: any click elsewhere closes it, in the middle of whatever it was doing.

import {changedByBackground, type NotifyKind} from "./connection";

export type ConnectionChange =
  | {change: "settle"}                                                   // what a read found unfinished (page IDs, the first builds' connection)
  | {change: "forget-insecure"; server: string}
  | {change: "plain-http"; server: string; tokenId: string}
  | {change: "order"; order: readonly string[]}
  | {change: "default"; server: string}
  | {change: "rename"; server: string; name: string}
  | {change: "notify"; server: string; kind: NotifyKind; on: boolean};

/** Answered once made (or refused): a rename's ``problem``, else nothing. */
export async function changeConnection(change: ConnectionChange): Promise<{problem?: "blank" | "duplicate" | null}> {
  return (await chrome.runtime.sendMessage({type: "dp-connection", ...change})) ?? {};
}

/** Called by a page as it starts: its own reads write nothing from then on. */
export const asExtensionPage = (): void => changedByBackground(() =>
  changeConnection({change: "settle"}).then(() => undefined, () => undefined));
