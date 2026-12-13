// SPDX-License-Identifier: GPL-2.0-or-later
// A DownloadPulse modal window sized to its content (operator, 2026-12-12: every extension modal
// looks like DP; no oversize window, no dead space). Only a popup-type window of our own: the
// browser's tab fallback (no windows API, as on Android) keeps its tab.

import {applyAppearance, type Appearance} from "../shared/appearance";

/** The modal's width, as popup.css draws it (``--dp-window-width``). */
const WIDTH = 400;

/** Draw this window in ``look`` (the theme the server it acts for reported), then fit it to what it shows. */
export async function presentWindow(look: Appearance | null | undefined): Promise<void> {
  applyAppearance(document.documentElement, look ?? null);
  const current = await chrome.windows?.getCurrent?.().catch(() => undefined);
  if (!current || current.type !== "popup" || current.id === undefined) return;
  const id = current.id;
  const main = document.querySelector<HTMLElement>("main")!;
  let last = "";
  const fit = (): void => {
    // The frame the browser draws around the page (title bar, borders), as it is now, added to the
    // content's own size. Measured again on every resize: a frame not yet final when the window
    // first opens (B2-2: Brave drew the window short, with a scroll bar) is corrected by the next
    // measurement, so nothing scrolls while the screen has room for it all.
    // The modal itself (never stretched to the window) is the content: the document's own scroll
    // size is never less than the window, so it could only ever grow it.
    const width = Math.min(screen.availWidth, WIDTH + Math.max(0, window.outerWidth - window.innerWidth));
    const height = Math.min(screen.availHeight,
      Math.ceil(main.getBoundingClientRect().height) + Math.max(0, window.outerHeight - window.innerHeight));
    const size = `${width}x${height}`;
    if (size === last) return;
    last = size;
    void chrome.windows.update(id, {width, height}).catch(() => undefined);
  };
  fit();
  // A section shown or put away in place (the grouping question) refits the window; so does the
  // window's own resize, until what it shows fits (the size then stops changing).
  new ResizeObserver(fit).observe(main);
  addEventListener("resize", fit);
}
