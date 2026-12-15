// SPDX-License-Identifier: GPL-2.0-or-later
// The one arming rule of DownloadPulse's decision windows (1.0.8, WS-A3: confirm.ts; B3-3: choose.ts).

/**
 * A window's deciding buttons answer only once the window has been in front this long (as the
 * browser's own permission dialogs wait): a window that comes up under a click or a key press already
 * on its way -- the person's hands still on the page, or elsewhere when it opens by itself -- can't
 * catch it.
 */
export const ARMED_AFTER_MS = 600;

/**
 * Tells `armed` whether the deciding buttons may answer: not yet, then yes once the window has been
 * in front for ARMED_AFTER_MS; not as soon as it loses the front, and the wait starts again whenever
 * it comes back. Answers ``rearm``: the window now shows a different decision (another question,
 * fingerprint or server), so nothing decides it until it has been shown that long too (AUDIT-1.0.16
 * R2-4) -- the same wait, the same rule, never a second one.
 */
export function armWhileInFront(armed: (ready: boolean) => void): () => void {
  let timer = 0;
  let inFront = true;
  const wait = (): void => {
    armed(false);
    clearTimeout(timer);
    timer = window.setTimeout(() => armed(true), ARMED_AFTER_MS);
  };
  addEventListener("focus", () => { inFront = true; wait(); });
  addEventListener("blur", () => { inFront = false; clearTimeout(timer); armed(false); });
  wait();
  return () => {
    if (inFront) wait();
    else { clearTimeout(timer); armed(false); }
  };
}
