// SPDX-License-Identifier: GPL-2.0-or-later
import {message} from "./i18n";
import type {Job} from "./server";

/** A download's title in this browser's language. DownloadPulse's own title first: it follows
 *  the transfer (a media download's resolved title replaces its link's placeholder). While that
 *  title is provisional, DownloadPulse also says which site it is on (``name_pending``, 1.0.12),
 *  and it is said here, "YouTube Download (Name Pending)"; once reading it has definitively
 *  stopped without one (``name_unavailable``, 1.0.15), "YouTube Download (Name Unavailable)".
 *  The state is DownloadPulse's, never read from its words. A DownloadPulse that says neither
 *  is shown as before, its own ``name``. */
export function jobName(job: Job): string {
  const provisional = (state: {site: string | null} | null | undefined, withSite: string, without: string) => {
    if (!state || typeof state !== "object") return "";
    const site = typeof state.site === "string" ? state.site.trim() : "";
    const said = site ? message(withSite, [site]) : message(without);
    return said && !said.startsWith("jobName") ? said : "";   // a catalog without the words: as before
  };
  const said = provisional(job.name_pending, "jobNamePendingSite", "jobNamePending")
    || provisional(job.name_unavailable, "jobNameUnavailableSite", "jobNameUnavailable");
  if (said) return said;
  const source = job.source ?? {};
  return job.name || job.display_name || String(source["name"] ?? "") || String((source["hosts"] as string[] | undefined)?.[0] ?? "")
    || String(source["kind"] ?? "");
}
