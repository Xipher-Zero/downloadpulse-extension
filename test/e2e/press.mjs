// SPDX-License-Identifier: GPL-2.0-or-later
// A press on a button that closes its own window (Send, Cancel, Confirm, Close in the
// extension's windows): the window may be gone before Playwright has finished its click,
// which Playwright then reports as an error although the press was delivered. That one
// error is the window closing, which is what the press is for. Only it is excepted, and
// the window must still close; anything else fails as before.

const CLOSED = /Target page, context or browser has been closed/;

/** A real (trusted) click on ``button``, which closes ``window``; settles once it has closed. */
export async function pressClosing(window, button) {
  const closed = window.waitForEvent("close");
  await button.click().catch((error) => {
    if (!CLOSED.test(String(error?.message ?? error))) throw error;
  });
  await closed;
}
