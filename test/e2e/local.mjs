// SPDX-License-Identifier: GPL-2.0-or-later
// "This computer's DownloadPulse" for each Playwright worker (the suite runs on several
// workers). The extension looks for DownloadPulse on 127.0.0.1:8095 and localhost:8095
// (src/shared/server.ts LOCAL_ORIGINS); every Chromium a test launches carries LOCAL_ARGS, which
// map exactly those two addresses to this worker's own port. The extension still asks
// 127.0.0.1:8095 (its URLs, Host header, origins and stored keys are unchanged); the connection
// lands on LOCAL_PORT, where this worker's fake DownloadPulse listens, or nothing does. So no two
// workers share a "this computer", and a real DownloadPulse on this computer's 8095 is never asked.
import net from "node:net";

/** Base port, then one per parallel worker (TEST_PARALLEL_INDEX is Playwright's 0..workers-1). */
export const LOCAL_PORT = Number(process.env.DP_TEST_PORT_BASE || 28100) + Number(process.env.TEST_PARALLEL_INDEX || 0);

/** Chromium's resolver: the two local origins, to this worker's port (and nothing else). */
export const LOCAL_ARGS = [`--host-resolver-rules=MAP 127.0.0.1:8095 127.0.0.1:${LOCAL_PORT}, MAP localhost:8095 127.0.0.1:${LOCAL_PORT}`];

/** For beforeAll: refuse to run where something else already answers on this worker's port. */
export async function requireLocalPortFree() {
  const free = await new Promise((done) => {
    const probe = net.createServer().once("error", () => done(false))
      .once("listening", () => probe.close(() => done(true))).listen(LOCAL_PORT, "127.0.0.1");
  });
  if (!free) {
    throw new Error(`127.0.0.1:${LOCAL_PORT} (this worker's stand-in for 8095) is in use. Refusing to run where something else `
      + "may answer; set DP_TEST_PORT_BASE to another free range, or run in a private network namespace (README).");
  }
}
