// SPDX-License-Identifier: GPL-2.0-or-later
import {message} from "./i18n";
import type {Job} from "./server";

const UNITS = ["rateKb", "rateMb", "rateGb", "rateTb"] as const;
/** The widest figure the formatter writes ("99.99 MB/s"): the slot is kept at least this wide. */
const WIDEST = Math.round(99.99 * 1024 * 1024);

/** A downloading row's speed slot (DownloadPulse 1.0.13 says ``bytes_per_second``): the text it
 *  shows -- the figure, or "—" while DownloadPulse has none, as its Downloads row shows it -- and
 *  the two widest texts it may show in this language, which it keeps room for so the estimate
 *  never moves. ``null``: no slot (an older DownloadPulse, or not downloading). */
export interface SpeedSlot { text: string; wide: string; below: string }

export function jobSpeedSlot(job: Job, locale: string, say: (key: string, substitutions?: string[]) => string = message): SpeedSlot | null {
  if (!("bytes_per_second" in job) || job.reason !== "downloading") return null;
  return {text: jobSpeed(job, locale, say) || "—", wide: jobSpeed({...job, bytes_per_second: WIDEST}, locale, say),
    below: say("rateBelowOneKb")};
}

/**
 * A download's current speed as DownloadPulse's Downloads row writes it (its app.js ``fmtSpeed``):
 * two decimals in KB/s, MB/s, GB/s or TB/s, the next unit from 100 (150 MB/s is 0.15 GB/s),
 * "<1 KB/s" below one, its 0 for a measured 0, in DownloadPulse's own words (``format.rate.*``).
 * The figure is the server's ``bytes_per_second`` (DownloadPulse 1.0.13), never measured here.
 * Absent (an older DownloadPulse) or ``null`` (no figure now): "", and the row is as before.
 */
export function jobSpeed(job: Job, locale: string, say: (key: string, substitutions?: string[]) => string = message): string {
  const speed = job.bytes_per_second;
  if (typeof speed !== "number" || !Number.isFinite(speed) || speed < 0) return "";
  if (speed === 0) return say("rateZero");
  if (speed < 1024) return say("rateBelowOneKb");
  let value = speed / 1024;
  let unit = 0;
  while (Number(value.toFixed(2)) >= 100 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return say(UNITS[unit]!, [figure(locale).format(value)]);
}

/** Exactly two decimals, ungrouped, in the browser's language: DownloadPulse's ``DPI18n.number(value, 2)``. */
function figure(locale: string): Intl.NumberFormat {
  const options = {minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false} as const;
  try {
    return new Intl.NumberFormat(locale, options);
  } catch {
    return new Intl.NumberFormat("en", options);
  }
}
