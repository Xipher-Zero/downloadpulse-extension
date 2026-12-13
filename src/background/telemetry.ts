// SPDX-License-Identifier: GPL-2.0-or-later
// The open popup's live figures (1.0.17, EC07): the progress, speed and estimate
// of one server's downloads that are downloading now, read from that server's
// own telemetry (1.0.15, GET /api/browser/v1/telemetry) when the popup asks for
// that server, at most every FLOOR_MS. Each server is asked and answered on its
// own (B01): a slow or unreachable server never holds back another's figures.
// It holds nothing between asks but each server's last answer and its pacing:
// no timer of its own, no storage write (the job list and its statuses stay the
// monitor's, monitor.ts), so with the popup closed nothing is read. Per server,
// one read at a time: an ask while one is on its way shares it. A server that
// fails is asked again after a bounded backoff. A server whose DownloadPulse does
// not say it answers (capabilities.telemetry), or with nothing downloading in its
// last listing, is never asked.

import {connections, keptCapabilities, token} from "../shared/connection";
import {readTelemetry, type Live} from "../shared/server";
import {cachedJobs} from "./monitor";

/** The popup's pace (its own timer); an ask sooner than FLOOR_MS after a read is answered from it. */
export const LIVE_MS = 500;
/** Below LIVE_MS by a timer's jitter, so asks LIVE_MS apart never skip one (1 Hz); a burst is still held. */
const FLOOR_MS = LIVE_MS - 100;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000];

/**
 * This background's lifetime: the answers' numbers count within it. Restarted (the browser stops
 * an idle worker), the numbers start again under another epoch, so the popup takes the new
 * lifetime's answers instead of holding them older than its last.
 */
const EPOCH = crypto.randomUUID();
/** Each read's number, in the order the reads began, across every server: never reused in this lifetime. */
let reads = 0;

interface Pace {
  last: {seq: number; jobs: Live[]} | null;
  reading: Promise<void> | null;
  readAt: number;
  failures: number;
  /** The token the last answer was read with: another token's answer is never given out. */
  browserToken: string | null;
}

const paces = new Map<string, Pace>();

/** What the popup is given for one server: its latest answer, numbered, or none (nothing live there). */
export type LiveAnswer = {epoch: string; seq: number; jobs: Live[]} | null;

/** ``server``'s live figures, read at most every FLOOR_MS; waits on that server's read alone. */
export async function liveFigures(server: string): Promise<LiveAnswer> {
  if (!(server in await connections())) {
    paces.delete(server);
    return null;
  }
  const answer = await liveOf(server);
  return answer ? {epoch: EPOCH, ...answer} : null;
}

async function liveOf(server: string): Promise<{seq: number; jobs: Live[]} | null> {
  const browserToken = await token(server);
  if (!browserToken || !(await keptCapabilities(server))?.telemetry) {
    paces.delete(server);
    return null;
  }
  // Nothing downloading in its last listing: not asked (a download starting is the listing's to say).
  if (!Object.values(await cachedJobs(server)).some((job) => job.reason === "downloading" && job.phase === "processing")) {
    paces.delete(server);
    return null;
  }
  let pace = paces.get(server);
  if (!pace || pace.browserToken !== browserToken) {
    pace = {last: null, reading: null, readAt: 0, failures: 0, browserToken};
    paces.set(server, pace);
  }
  const wait = pace.failures ? BACKOFF_MS[Math.min(pace.failures, BACKOFF_MS.length) - 1]! : FLOOR_MS;
  if (!pace.reading && Date.now() - pace.readAt >= wait) pace.reading = read(server, browserToken, pace);
  if (pace.reading) await pace.reading;
  // Given out only while the connection still holds the token it was read with (a re-pairing or a
  // disconnection during the wait ends it): another identity's answer, or a gone connection's, never.
  return paces.get(server) === pace && pace.browserToken === browserToken && (await token(server)) === browserToken
    ? pace.last : null;
}

async function read(server: string, browserToken: string, pace: Pace): Promise<void> {
  pace.readAt = Date.now();
  const seq = ++reads;
  try {
    const jobs = await readTelemetry(server, browserToken);
    // Disconnected, or connected again as another identity, while it was read: dropped.
    if ((await token(server)) !== browserToken || paces.get(server) !== pace) return;
    pace.last = {seq, jobs};
    pace.failures = 0;
  } catch {
    // Unreachable, refused or malformed: no live figures (the popup shows the listing's again), and
    // asked again after the backoff. A refused token is the monitor's to handle (monitor.ts).
    if (paces.get(server) === pace) pace.last = null;
    pace.failures += 1;
  } finally {
    pace.reading = null;
  }
}
