// SPDX-License-Identifier: GPL-2.0-or-later
// 1.0.8 (WS-A3): in Firefox, a press on an in-page button never sends by itself: DownloadPulse's
// own small window shows the site and the links, and only Send there sends (background/confirm.ts).
// Driven here in Chromium, with a test build that confirms in every browser
// (DP_CONFIRM_EVERYWHERE=1 -> dist/test-confirm, built once by test/global-setup.mjs). Same port rule as
// onboarding.spec.mjs.
import {test, expect, chromium} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {fakeSite} from "./fake-site.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const EXT = resolve("dist/test-confirm/chromium");

test.beforeAll(requireLocalPortFree);

let dp, site, context, profile, extensionId;

test.beforeEach(async ({}, testInfo) => {
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  site = await fakeSite();
  profile = await mkdtemp(join(tmpdir(), "dp-ext-confirm-"));
  context = await chromium.launchPersistentContext(profile, {
    // The modal's own test measures the real window (B2-2): no emulated viewport there.
    channel: "chromium", headless: true, viewport: testInfo.title.startsWith("drawn as DP") ? null : {width: 1100, height: 800},
    args: [...LOCAL_ARGS, `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  extensionId = new URL(worker.url()).host;
});

test.afterEach(async () => {
  await context.close();
  await rm(profile, {recursive: true, force: true});
  await dp.close();
  await site.close();
});

async function connect() {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await popup.getByRole("button", {name: "Connect to DownloadPulse", exact: true}).click();
  await popup.getByRole("button", {name: "Agree and continue"}).click();
  await popup.getByRole("button", {name: "Connect", exact: true}).click();
  await expect(popup.getByTestId("code")).toBeVisible();
  dp.answer("approved");
  await popup.getByRole("button", {name: "Not now"}).click({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
  await popup.close();
}

async function open(path) {
  const page = await context.newPage();
  await page.goto(`${site.base}${path}`);
  await page.waitForTimeout(300);
  return page;
}

const buttons = (page) => page.evaluate(() => [...document.documentElement.children]
  .filter((host) => host.localName === "div" && host.matches(":popover-open") && host.style.bottom !== "16px").map((host) => {
    const r = host.getBoundingClientRect();
    return {x: r.left + r.width / 2, y: r.top + r.height / 2};
  }));
/** DP's modal standard (operator, 2026-12-12), measured in the window as drawn: the theme the
 *  server reported, a header and a footer separator, Cancel at the footer's start and the
 *  primary action at its end on one row, and the window sized to its content (never stretched). */
async function modalShape(window) {
  return window.evaluate(async () => {
    const main = document.querySelector("main.dp-modal");
    const header = main.querySelector(".dp-modal__header"), footer = main.querySelector(".dp-modal__footer");
    const [cancel, primary] = [...footer.querySelectorAll(".dp-btn")].map((b) => b.getBoundingClientRect());
    const f = footer.getBoundingClientRect(), m = main.getBoundingClientRect();
    const style = getComputedStyle(footer), rtl = getComputedStyle(main).direction === "rtl";
    const start = rtl ? f.right - parseFloat(style.paddingRight) : f.left + parseFloat(style.paddingLeft);
    const end = rtl ? f.left + parseFloat(style.paddingLeft) : f.right - parseFloat(style.paddingRight);
    const frame = await chrome.windows.getCurrent();
    return {palette: document.documentElement.dataset.palette, mode: document.documentElement.dataset.mode,
      background: getComputedStyle(document.body).backgroundColor,
      headerRule: getComputedStyle(header).borderBottomWidth, footerRule: style.borderTopWidth,
      oneRow: Math.abs(cancel.top - primary.top) <= 1,
      cancelAtStart: Math.abs((rtl ? cancel.right : cancel.left) - start) <= 1,
      primaryAtEnd: Math.abs((rtl ? primary.left : primary.right) - end) <= 1,
      // Never stretched to the window: the footer ends the content, and the modal is its content's height.
      unstretched: Math.abs(f.bottom - m.bottom) <= 1 && Math.abs(m.height - main.scrollHeight) <= 1 && m.height <= innerHeight + 1,
      contentHeight: Math.ceil(main.scrollHeight), windowType: frame.type, windowWidth: frame.width, windowHeight: frame.height,
      // B2-2: drawn large enough that nothing scrolls, either way (a real window, not an emulated viewport).
      noScroll: document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth};
  });
}

const confirmations = () => context.pages().filter((page) => page.url().includes("/confirm/confirm.html"));

/** The person's hover and press on a link's button: answered by a confirmation window. */
async function press(page, selector) {
  const box = await page.locator(selector).boundingBox();
  await page.mouse.move(box.x + 5, box.y + box.height / 2, {steps: 3});
  await expect.poll(async () => (await buttons(page)).length).toBe(1);
  const [at] = await buttons(page);
  await page.mouse.move(at.x, at.y, {steps: 3});
  await page.waitForTimeout(400);
  await page.mouse.click(at.x, at.y);
}

test("a press opens DownloadPulse's window with the site and the link; only Send there sends @ci", async () => {
  await connect();
  const page = await open("/page");
  const asked = context.waitForEvent("page");
  await press(page, "#magnet");
  const window = await asked;
  await window.waitForLoadState();
  // Send waits a moment before it answers (a window that comes up under a press already on its way can't catch it).
  const send = window.getByRole("button", {name: "Send", exact: true});
  await expect(send).toBeDisabled({timeout: 300});
  await expect(window.getByRole("heading", {name: "Send to DownloadPulse?"})).toBeVisible();
  await expect(window.getByTestId("site")).toHaveText(`Site: ${new URL(site.base).host}`);
  await expect(window.getByTestId("count")).toHaveText("Links: 1");
  await expect(window.getByTestId("links")).toHaveText(`magnet:?xt=urn:btih:${"d".repeat(40)}&dn=thing`);
  await page.waitForTimeout(800);
  expect(dp.state.jobs).toEqual([]);                                 // nothing sent by the press itself
  await expect(send).toBeEnabled();
  const closed = window.waitForEvent("close");
  await send.click();
  await closed;
  await expect.poll(() => dp.state.jobs.length).toBe(1);
  expect(dp.state.jobs[0].body.source).toEqual({kind: "magnet", magnet: `magnet:?xt=urn:btih:${"d".repeat(40)}&dn=thing`});
});

test("drawn as DP's own modal: the server's theme, Cancel at the start, Send at the end, sized to its content", async () => {
  dp.state.appearance = {mode: "light", dark_palette: "dracula", light_palette: "gruvbox-light"};
  await connect();
  const page = await open("/page");
  const asked = context.waitForEvent("page");
  await press(page, "#magnet");
  const window = await asked;
  await window.waitForLoadState();
  await expect(window.getByRole("heading", {name: "Send to DownloadPulse?"})).toBeVisible();
  await expect.poll(async () => {
    const shape = await modalShape(window);
    return shape.windowType === "popup" && shape.windowWidth >= 400 && shape.windowWidth <= 440
      && shape.windowHeight >= shape.contentHeight && shape.windowHeight <= shape.contentHeight + 120 && shape.noScroll;
  }, {timeout: 5_000}).toBe(true);
  const shape = await modalShape(window);
  expect({palette: shape.palette, mode: shape.mode, background: shape.background})
    .toEqual({palette: "gruvbox-light", mode: "light", background: "rgb(242, 229, 188)"});
  expect([shape.headerRule, shape.footerRule, shape.oneRow, shape.cancelAtStart, shape.primaryAtEnd, shape.unstretched])
    .toEqual(["1px", "1px", true, true, true, true]);
  if (process.env.DP_SHOTS) await window.screenshot({path: `${process.env.DP_SHOTS}/ext-modal-confirm-ltr.png`});
  await window.getByRole("button", {name: "Cancel"}).click();
  expect(dp.state.jobs).toEqual([]);
});

test("Cancel, or closing the window, sends nothing; one window at a time per tab", async () => {
  await connect();
  const page = await open("/page");
  let asked = context.waitForEvent("page");
  await press(page, "#zip");
  let window = await asked;
  await window.waitForLoadState();
  // Pressed again while the tab's window is open: no second window.
  await page.mouse.move(1, 1);
  await page.waitForTimeout(500);
  await press(page, "#magnet");
  await page.waitForTimeout(1000);
  expect(confirmations().length).toBe(1);
  let closed = window.waitForEvent("close");
  await window.getByRole("button", {name: "Cancel"}).click();
  await closed;
  await page.waitForTimeout(800);
  expect(dp.state.jobs).toEqual([]);
  // Closed without an answer.
  await page.mouse.move(1, 1);
  await page.waitForTimeout(500);
  asked = context.waitForEvent("page");
  await press(page, "#zip");
  window = await asked;
  await window.waitForLoadState();
  await window.close();
  await page.waitForTimeout(800);
  expect(dp.state.jobs).toEqual([]);
  // The next press asks again (the closed one is forgotten).
  await page.mouse.move(1, 1);
  await page.waitForTimeout(500);
  asked = context.waitForEvent("page");
  await press(page, "#zip");
  window = await asked;
  await window.waitForLoadState();
  await expect(window.getByTestId("count")).toHaveText("Links: 1");
});

test("a selection's batch is confirmed with its links listed", async () => {
  await connect();
  const page = await open("/page");
  await page.locator("#live").scrollIntoViewIfNeeded();
  const live = await page.locator("#live").boundingBox();
  await page.mouse.move(live.x + 1, live.y + 4);
  await page.mouse.down();
  await page.mouse.move(live.x + live.width - 2, live.y + live.height - 4, {steps: 10});
  await page.mouse.up();
  await page.waitForTimeout(600);
  await expect.poll(async () => (await buttons(page)).length).toBe(1);
  const [at] = await buttons(page);
  const asked = context.waitForEvent("page");
  await page.mouse.move(at.x, at.y, {steps: 3});
  await page.waitForTimeout(300);
  await page.mouse.click(at.x, at.y);
  const window = await asked;
  await window.waitForLoadState();
  await expect(window.getByTestId("count")).toHaveText("Links: 3");
  await expect(window.getByTestId("links").locator("li")).toHaveText(["https://1fichier.com/?j93yc0n4g08jsox2nipk",
    "https://rapidgator.net/file/119ce5/GF161126-HITC-RN.rar.html", "https://gofile.io/d/AM5Js2xh"]);
  expect(dp.state.jobs).toEqual([]);
  const send = window.getByRole("button", {name: "Send", exact: true});
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => dp.state.jobs.length).toBe(1);
  expect(dp.state.jobs[0].body.source.links.length).toBe(3);
});

test("the audit's hostile page opens no window and sends nothing", async () => {
  await connect();
  const page = await open("/hostile");
  await page.evaluate(() => window.attack());
  await page.waitForTimeout(1500);
  expect(confirmations()).toEqual([]);
  expect(dp.state.jobs).toEqual([]);
});

test("with two servers (WS-X1), the window names the one chosen in the page's list, and it goes there only", async () => {
  test.setTimeout(90_000);
  await connect();
  const second = await fakeDownloadPulse();
  try {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
    await popup.getByTestId("add-server").click();
    await expect(popup.locator('section[data-state="not_found"]')).toBeVisible({timeout: 10_000});
    await popup.getByLabel("Server address").filter({visible: true}).fill(`http://localhost:${second.port}`);
    await popup.getByRole("button", {name: "Connect to server"}).click();
    await expect(popup.getByTestId("code")).toBeVisible();
    second.answer("approved");
    await expect(popup.locator('section[data-state="connected"]')).toBeVisible({timeout: 15_000});
    await popup.close();
    const page = await open("/page");
    const box = await page.locator("#magnet").boundingBox();
    await page.mouse.move(box.x + 5, box.y + box.height / 2, {steps: 3});
    const layer = () => page.evaluate(() => {
      const host = [...document.documentElement.children].find((item) => item.localName === "div" && item.matches(":popover-open"));
      const r = host.getBoundingClientRect();
      return {left: r.left, top: r.top, height: r.height};
    });
    await expect.poll(async () => (await buttons(page)).length).toBe(1);
    let at = await layer();
    await page.mouse.move(at.left + 29, at.top + 11, {steps: 3});
    await page.waitForTimeout(400);
    await page.mouse.click(at.left + 29, at.top + 11);                  // ▾
    await expect.poll(async () => (await layer()).height).toBeGreaterThan(70);
    at = await layer();
    const asked = context.waitForEvent("page");
    await page.mouse.move(at.left + 40, at.top + 70, {steps: 2});
    await page.waitForTimeout(400);
    await page.mouse.click(at.left + 40, at.top + 70);                  // the second server
    const window = await asked;
    await window.waitForLoadState();
    // "Sent to: [its icon] its name" (operator, 2026-12-12): the label, that server's own icon, its name.
    const to = window.getByTestId("to");
    await expect(to.locator(".dp-sent-to__label")).toHaveText("Sent to:");
    await expect(to.locator("svg.dp-server-icon")).toHaveCount(1);
    await expect(to.locator(".dp-server-name")).toHaveText("localhost 2");
    if (process.env.DP_SHOTS) await window.screenshot({path: `${process.env.DP_SHOTS}/ext-modal-confirm-sent-to.png`});
    await page.waitForTimeout(800);
    const closed = window.waitForEvent("close");
    await window.getByRole("button", {name: "Send", exact: true}).click();
    await closed;
    await expect.poll(() => second.state.jobs.length).toBe(1);
    expect(dp.state.jobs).toEqual([]);
  } finally {
    await second.close();
  }
});
