// SPDX-License-Identifier: GPL-2.0-or-later
// WS-E5: the extension speaks the browser's language, and right to left
// where that language is (Arabic): the popup's words come from that locale's
// catalog, never English.
import {test, expect, chromium} from "@playwright/test";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {LOCAL_ARGS} from "../e2e/local.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");

for (const [lang, folder, dir] of [["de", "de", "ltr"], ["ar", "ar", "rtl"], ["zh-CN", "zh_CN", "ltr"], ["pt-BR", "pt_BR", "ltr"], ["bg", "bg", "ltr"]]) {
  test(`the popup in ${lang} @ci`, async () => {
    const profile = await mkdtemp(join(tmpdir(), "dp-ext-locale-"));
    const context = await chromium.launchPersistentContext(profile, {
      channel: "chromium", headless: true, locale: lang,
      args: [...LOCAL_ARGS, `--lang=${lang}`, `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
    });
    try {
      const catalog = JSON.parse(await readFile(join(EXT, "_locales", folder, "messages.json"), "utf8"));
      const english = JSON.parse(await readFile(join(EXT, "_locales", "en", "messages.json"), "utf8"));
      const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
      const popup = await context.newPage();
      await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup/popup.html`);
      await expect(popup.getByTestId("status")).toHaveText(catalog.popupNotConnected.message);
      expect(catalog.popupNotConnected.message).not.toBe(english.popupNotConnected.message);
      // The connect tile: its two lines in the language, its accessible name the whole phrase.
      const tile = popup.locator("button[data-action='connect-local']").first();
      await expect(tile).toHaveAttribute("aria-label", catalog.popupConnect.message);
      await expect(tile).toContainText(catalog.connectTileBottom.message);
      // The right-click way quotes the menu item exactly as the menu says it.
      await expect(popup.getByTestId("welcome-right-click")).toContainText(catalog.menuSend.message);
      await expect(popup.locator("html")).toHaveAttribute("dir", dir);
      // A provisional title (DownloadPulse's name_pending) in the language, the site's own name kept.
      const pending = await popup.evaluate(() => [chrome.i18n.getMessage("jobNamePendingSite", ["YouTube"]),
        chrome.i18n.getMessage("jobNamePending")]);
      expect(pending).toEqual([catalog.jobNamePendingSite.message.replace("$SITE$", "YouTube"), catalog.jobNamePending.message]);
      expect(pending[0]).toContain("YouTube");
      expect(pending[1]).not.toBe(english.jobNamePending.message);
      // Its definitive state (name_unavailable, 1.0.15) likewise, and never after a dash.
      const unavailable = await popup.evaluate(() => [chrome.i18n.getMessage("jobNameUnavailableSite", ["YouTube"]),
        chrome.i18n.getMessage("jobNameUnavailable")]);
      expect(unavailable).toEqual([catalog.jobNameUnavailableSite.message.replace("$SITE$", "YouTube"),
        catalog.jobNameUnavailable.message]);
      expect(unavailable[0]).toContain("YouTube");
      expect(unavailable[1]).not.toBe(english.jobNameUnavailable.message);
      for (const said of [...pending, ...unavailable]) expect(said).not.toContain("\u2014");
      // Stop's confirmation (1.0.12), in the language, fits a narrow popup in either direction:
      // the dialog filled as the popup fills it, then measured.
      await popup.setViewportSize({width: 300, height: 560});
      const fit = await popup.evaluate(() => {
        const dialog = document.querySelector("dialog.dp-dialog");
        const say = (id, key) => { document.querySelector(`[data-testid="${id}"]`).textContent = chrome.i18n.getMessage(key); };
        say("dialog-title", "dialogStopTitle");
        say("dialog-account", "dialogStopMessage");
        say("dialog-confirm", "dialogStopConfirm");
        document.querySelector('[data-testid="dialog-after"]').hidden = true;
        dialog.showModal();
        const box = dialog.getBoundingClientRect();
        const buttons = [...dialog.querySelectorAll("button")].map((button) => button.getBoundingClientRect());
        const result = {inside: box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
          noOverflow: dialog.scrollWidth <= dialog.clientWidth,
          buttonsInside: buttons.every((b) => b.left >= box.left && b.right <= box.right),
          confirmText: document.querySelector('[data-testid="dialog-confirm"]').textContent};
        dialog.close();
        return result;
      });
      expect(fit).toEqual({inside: true, noOverflow: true, buttonsInside: true, confirmText: catalog.dialogStopConfirm.message});
    } finally {
      await context.close();
      await rm(profile, {recursive: true, force: true});
    }
  });
}
