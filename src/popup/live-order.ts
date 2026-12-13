// SPDX-License-Identifier: GPL-2.0-or-later
// The open popup's rule for live figures (1.0.17, EC07): which background answer replaces the one it
// holds. Answers are numbered (``seq``) within one background lifetime (``epoch``, background
// telemetry.ts): within a lifetime an older or repeated answer never replaces a newer one; a new
// lifetime's answer (the background was restarted, its numbers begun again) always does.

export interface Numbered {
  epoch: string;
  seq: number;
}

/** Whether ``answer`` replaces ``held`` (none held: it does). */
export function replacesLive(held: Numbered | undefined, answer: Numbered): boolean {
  return !held || held.epoch !== answer.epoch || answer.seq > held.seq;
}
