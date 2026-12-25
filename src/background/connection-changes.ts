// SPDX-License-Identifier: GPL-2.0-or-later
// The popup's changes to the saved connections (shared/connection-change.ts), made here by their one owner.

import {
  choosePlainHttp, forgetInsecure, NOTIFY_KINDS, renameServer, servers, setDefaultServer, setNotify, setServerOrder,
  type NotifyKind,
} from "../shared/connection";

const text = (value: unknown): value is string => typeof value === "string" && value !== "";

/** One change, answered once made; anything that is not exactly one changes nothing. */
export async function changed(asked: Record<string, unknown>): Promise<{problem?: "blank" | "duplicate" | null}> {
  const {change, server} = asked;
  if (change === "settle") await servers();
  else if (change === "order") {
    if (Array.isArray(asked["order"]) && asked["order"].every(text)) await setServerOrder(asked["order"]);
  } else if (!text(server)) return {};
  else if (change === "forget-insecure") await forgetInsecure(server);
  else if (change === "plain-http" && text(asked["tokenId"])) await choosePlainHttp(server, asked["tokenId"]);
  else if (change === "default") await setDefaultServer(server);
  else if (change === "rename" && typeof asked["name"] === "string") return {problem: await renameServer(server, asked["name"])};
  else if (change === "notify" && NOTIFY_KINDS.includes(asked["kind"] as NotifyKind) && typeof asked["on"] === "boolean") {
    await setNotify(server, asked["kind"] as NotifyKind, asked["on"]);
  }
  return {};
}
