// SPDX-License-Identifier: GPL-2.0-or-later
import type {Job} from "./server";

/** A download's Pause/Resume control, as DownloadPulse's Downloads row shows it (1.0.12). A
 *  download whose Pause would discard its progress (``pause_discards_progress``) shows Stop,
 *  which asks first and then sends the same pause; a paused one whose Resume starts over
 *  (``resume_restarts``) shows Restart, which sends the same resume. A DownloadPulse that
 *  does not say either is shown as before: Pause and Resume. ``null``: no control (paused by
 *  everything at once is not this browser's to lift). */
export type JobControl = "pause" | "stop" | "resume" | "restart";

export function jobControl(job: Job): JobControl | null {
  if (job.reason === "paused") {
    // The person may resume any paused download of theirs, whoever paused it, as they can
    // in DownloadPulse -- not everything paused at once (operator, 2026-11-22).
    if (job.paused_by === "administrator") return null;
    return job.resume_restarts === true ? "restart" : "resume";
  }
  return job.pause_discards_progress === true ? "stop" : "pause";
}
