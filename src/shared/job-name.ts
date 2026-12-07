// SPDX-License-Identifier: GPL-2.0-or-later
import {message} from "./i18n";
import type {Job} from "./server";

/** A download's title in this browser's language. DownloadPulse's own title first: it follows
 *  the transfer (a media download's resolved title replaces its link's placeholder). While that
 *  title is provisional, DownloadPulse also says which site it is on (``name_pending``, 1.0.12),
 *  and it is said here, "YouTube Download — Name Pending"; a DownloadPulse that does not say so
 *  is shown as before, its own ``name``. */
export function jobName(job: Job): string {
  const pending = job.name_pending;
  if (pending && typeof pending === "object") {
    const site = typeof pending.site === "string" ? pending.site.trim() : "";
    const said = site ? message("jobNamePendingSite", [site]) : message("jobNamePending");
    if (said && !said.startsWith("jobNamePending")) return said;   // a catalog without the words: as before
  }
  const source = job.source ?? {};
  return job.name || job.display_name || String(source["name"] ?? "") || String((source["hosts"] as string[] | undefined)?.[0] ?? "")
    || String(source["kind"] ?? "");
}
