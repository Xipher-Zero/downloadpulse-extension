// SPDX-License-Identifier: GPL-2.0-or-later
// Keeps each connected DownloadPulse's appearance current: read from its browser
// session when the dropdown opens and, while it stays open, with each of its
// keep-fresh calls (every 4 s), so a theme chosen in DownloadPulse shows within
// seconds, and with it what that DownloadPulse takes with a link (its session's
// capabilities, kept by connection.ts). The default server's is what the
// extension's pages and the toolbar are drawn in (WS-X1); every server's own is
// what its identity icon is drawn in (1.0.17, EC06). REFRESH_MS only absorbs a
// burst. A failure keeps the last answer; a revoked token is the monitor's to handle.

import {saveAppearance, saveServerAppearance} from "../shared/appearance";
import {defaultServer, keepCapabilities, reconcileCorrespondence, servers, token, whileConnectedWith} from "../shared/connection";
import {readSession} from "../shared/server";

const REFRESH_MS = 2_000;
let readAt = 0;

/** ``now``: whatever was read a moment ago (the default server changed, WS-X1). */
export async function refreshAppearance(now = false): Promise<void> {
  if (!now && Date.now() - readAt < REFRESH_MS) return;
  readAt = Date.now();
  const failed = await Promise.all((await servers()).map((item) => refreshOne(item.server)));
  if (failed.some(Boolean)) readAt = 0;   // one unreachable now: the next opening asks again
}

/** One server's session read: its appearance and capabilities kept. Answers whether it failed. */
async function refreshOne(server: string): Promise<boolean> {
  const browserToken = await token(server);
  if (!browserToken) return false;
  try {
    const session = await readSession(server, browserToken);
    // Kept only while still connected with that token: a read begun before a disconnect (or a
    // reconnection as another identity) never writes the old one's appearance back.
    await whileConnectedWith(server, browserToken, () => saveServerAppearance(server, session.appearance));
    // Still the default when it answered: a read begun before the default changed never paints the old one's colours.
    if ((await defaultServer()) === server) await saveAppearance(session.appearance);
    // The same answer keeps what this DownloadPulse takes with a link current (connection.ts).
    await keepCapabilities(server, browserToken, session);
    // And which account the connection is, as this answer establishes it (history.ts).
    await reconcileCorrespondence(server, browserToken, session.account.correspondence);
    return false;
  } catch {
    return true;
  }
}
