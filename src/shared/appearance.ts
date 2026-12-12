// SPDX-License-Identifier: GPL-2.0-or-later
// The person's DownloadPulse appearance, the extension's pages drawn in it
// (operator, 2026-11-18). DownloadPulse is its truth: its browser session
// answers the mode and each mode's palette, by ID (BROWSER_CLIENT.md); the
// extension keeps the last answer (not a secret) and carries the palettes'
// colours (palettes.ts). Before any answer -- not connected, or an older
// DownloadPulse -- the pages follow the browser's light or dark preference.

import {knownPalette, NATIVE, PALETTES, type Mode} from "./palettes";

export interface Appearance {
  mode: Mode;
  dark_palette: string;
  light_palette: string;
}

const KEY = "appearance";
/**
 * Each connected server's own appearance, by origin (1.0.17, EC06): the person's appearance on that
 * DownloadPulse, which its identity icon is drawn in. Its one writer reads it from that server's
 * own session (background/appearance.ts, pairing.ts), only while connected with the token it was
 * read with; it goes with the connection (connection.ts). ``KEY`` stays what the extension's own
 * pages and the toolbar are drawn in: the default server's, written by the same reads.
 */
export const SERVER_APPEARANCE = "serverAppearance";
/** A palette ID longer than any in the catalog is no palette ID. */
const ID_MAX = 64;

/** The appearance DownloadPulse said, if it said a well-formed one. */
export function parseAppearance(value: unknown): Appearance | null {
  const given = value as Partial<Appearance> | null;
  if (!given || (given.mode !== "dark" && given.mode !== "light")) return null;
  if (typeof given.dark_palette !== "string" || typeof given.light_palette !== "string") return null;
  if (given.dark_palette.length > ID_MAX || given.light_palette.length > ID_MAX) return null;
  return {mode: given.mode, dark_palette: given.dark_palette, light_palette: given.light_palette};
}

export async function appearance(): Promise<Appearance | null> {
  return parseAppearance((await chrome.storage.local.get(KEY))[KEY]);
}

export async function saveAppearance(value: unknown): Promise<void> {
  const parsed = parseAppearance(value);
  if (parsed) await chrome.storage.local.set({[KEY]: parsed});
}

/**
 * What a window acting for ``server`` is drawn in (the DP modal standard, operator 2026-12-12):
 * that server's own appearance, else the default server's (``KEY``), else none (DP's own theme).
 */
export async function appearanceFor(server: string | undefined): Promise<Appearance | null> {
  return (server ? (await serverAppearances())[server] : undefined) ?? await appearance();
}

/** Every connected server's appearance as last read, by origin (a malformed one is none). */
export async function serverAppearances(): Promise<Record<string, Appearance>> {
  const stored = (await chrome.storage.local.get(SERVER_APPEARANCE))[SERVER_APPEARANCE] as Record<string, unknown> | undefined;
  return Object.fromEntries(Object.entries(stored ?? {}).flatMap(([server, value]) => {
    const parsed = parseAppearance(value);
    return parsed ? [[server, parsed]] : [];
  }));
}

/**
 * ``server``'s appearance as its session said it: kept when well-formed and changed. A server that
 * says none (an older DownloadPulse) keeps none, so its name shows without an icon. The caller
 * writes it only while still connected with the token it was read with.
 */
export async function saveServerAppearance(server: string, value: unknown): Promise<void> {
  const parsed = parseAppearance(value);
  const stored = (await chrome.storage.local.get(SERVER_APPEARANCE))[SERVER_APPEARANCE] as Record<string, unknown> | undefined;
  const all = {...(stored ?? {})};
  if (JSON.stringify(all[server] ?? null) === JSON.stringify(parsed)) return;
  if (parsed) all[server] = parsed;
  else delete all[server];
  await chrome.storage.local.set({[SERVER_APPEARANCE]: all});
}

const PROPERTIES = ["bg-app", "surface-1", "surface-2", "surface-3", "text-primary", "text-secondary", "text-muted",
  "border-default", "accent-purple", "accent-purple-bright", "accent-blue", "accent-blue-bright", "accent-rgb", "accent-contrast"];

/** Draw ``root`` in ``value``: its mode, and that mode's palette (an unknown palette is the mode's native one). */
export function applyAppearance(root: HTMLElement, value: Appearance | null): void {
  for (const name of PROPERTIES) root.style.removeProperty(`--dp-${name}`);
  if (!value) {
    delete root.dataset["mode"];
    delete root.dataset["palette"];
    delete root.dataset["paletteKind"];
    return;
  }
  const palette = knownPalette(value.mode, value.mode === "dark" ? value.dark_palette : value.light_palette);
  root.dataset["mode"] = value.mode;
  root.dataset["palette"] = palette;
  // An alternative palette: its buttons, focus ring, track, brand and logo are derived from its accents (popup.css).
  root.dataset["paletteKind"] = palette === NATIVE[value.mode] ? "native" : "alternative";
  const tokens = PALETTES[value.mode][palette]!;
  for (const [name, colour] of Object.entries(tokens)) root.style.setProperty(`--dp-${name}`, colour);
}
