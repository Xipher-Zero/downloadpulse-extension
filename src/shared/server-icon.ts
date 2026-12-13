// SPDX-License-Identifier: GPL-2.0-or-later
// Each server's identity icon (1.0.17, EC06): DownloadPulse's mark in that server's own appearance.
// One builder for every page that names a server: the popup (its lists, menus and Settings cards)
// and the confirm windows' "Sent to" line (operator, 2026-12-12).

import type {Appearance} from "./appearance";
import {logoColours} from "./logo-mark";
import {knownPalette} from "./palettes";

const LOGO_PARTS = [["surface", 0], ["outline-start", 1], ["outline-end", 2], ["arrow-start", 3], ["arrow-mid", 4],
  ["arrow-end", 5], ["ekg-start", 6], ["ekg-mid", 7], ["ekg-end", 8]] as const;
let iconCount = 0;

/**
 * ``mark`` (logo.svg, inlined by the build into the page) drawn in ``look``: decorative (the
 * server's name is beside it), its colours this extension's own palette values for the server's
 * palette ID (logo-mark.ts), never a value the server sent. Its gradient and filter IDs are its
 * own, so another server's icon never paints it.
 */
export function themedServerIcon(mark: SVGSVGElement, look: Appearance): SVGSVGElement {
  const icon = mark.cloneNode(true) as SVGSVGElement;
  icon.setAttribute("class", "dp-server-icon");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");
  for (const element of icon.querySelectorAll("title, desc")) element.remove();
  const suffix = `-icon${++iconCount}`;
  for (const element of icon.querySelectorAll("[id]")) element.id += suffix;
  for (const element of icon.querySelectorAll("[fill], [stroke], [filter]")) {
    for (const name of ["fill", "stroke", "filter"]) {
      const value = element.getAttribute(name);
      if (value?.startsWith("url(#")) element.setAttribute(name, `${value.slice(0, -1)}${suffix})`);
    }
  }
  const colours = logoColours(look);
  const values = [colours.surface, ...colours.outline, ...colours.arrow, ...colours.ekg];
  for (const [name, at] of LOGO_PARTS) icon.style.setProperty(`--dp-logo-${name}`, values[at]!);
  icon.dataset["mode"] = look.mode;
  icon.dataset["palette"] = knownPalette(look.mode, look.mode === "dark" ? look.dark_palette : look.light_palette);
  return icon;
}
