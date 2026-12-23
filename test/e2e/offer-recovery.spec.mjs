// SPDX-License-Identifier: GPL-2.0-or-later
// A page open for long (1.0.21): the question "what may be offered here?" that is never answered, is
// refused, or is answered too late never leaves the page without its buttons for good, and never
// brings one up for a pointer, an address or a visit that is over. The whole path is real: the page's
// own content script, the background's dp-state answer, held where it reads its storage.
// Same port rule as onboarding.spec.mjs (local.mjs).
import {test, expect, chromium} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {fakeSite} from "./fake-site.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");
const KEPT_MS = 5_100;      // an answer is kept 5 s (content/index.ts mayOffer)
const DEADLINE_MS = 3_200;  // and awaited 3 s (ANSWER_MS)

test.beforeAll(requireLocalPortFree);

let dp, site, context, profile, worker, page;

test.beforeEach(async () => {
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  site = await fakeSite();
  profile = await mkdtemp(join(tmpdir(), "dp-ext-recovery-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, viewport: {width: 1100, height: 800},
    args: [...LOCAL_ARGS, `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup/popup.html`);
  await popup.getByRole("button", {name: "Connect to DownloadPulse", exact: true}).click();
  await popup.getByRole("button", {name: "Agree and continue"}).click();
  await popup.getByRole("button", {name: "Connect", exact: true}).click();
  await expect(popup.getByTestId("code")).toBeVisible();
  dp.answer("approved");
  await popup.getByRole("button", {name: "Not now"}).click({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
  await popup.close();   // it reads the same storage: only the page's questions are held here
  page = await context.newPage();
  await page.goto(`${site.base}/page`);
  await page.evaluate(() => { window.sameDocument = true; });
  // The button is there at first, as on a page just opened.
  await hoverVideo();
  await expect.poll(shown).toBe(1);
  await page.mouse.move(1, 1, {steps: 3});
  await expect.poll(shown).toBe(0);
});

test.afterEach(async () => {
  await context.close();
  await rm(profile, {recursive: true, force: true});
  await dp.close();
  await site.close();
});

const shown = () => page.evaluate(() => [...document.querySelectorAll(":root > div[popover]")]
  .filter((host) => host.matches(":popover-open")).length);

async function hoverVideo() {
  const box = await page.locator("#video").boundingBox();
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.move(box.x + box.width / 2, box.y + 30, {steps: 4});
}

/** From now the background's answers to the page: "never", "refused", or "held" until ``release``. */
async function answers(how) {
  await worker.evaluate((mode) => {
    const area = chrome.storage.local;
    globalThis.dpAsked ??= (() => {
      const asked = {count: 0};
      chrome.runtime.onMessage.addListener((request) => { if (request?.type === "dp-state") asked.count += 1; });
      return asked;
    })();
    globalThis.dpAsked.count = 0;
    globalThis.dpHeld = [];
    globalThis.dpRead ??= area.get.bind(area);
    area.get = (...args) => mode === "never" ? new Promise(() => {})
      : mode === "refused" ? Promise.reject(new Error("storage refused"))
        : new Promise((done) => globalThis.dpHeld.push(() => done(globalThis.dpRead(...args))));
  }, how);
}
const asked = () => worker.evaluate(() => globalThis.dpAsked.count);
/** The background answers as it should again; whatever was held is answered now. */
const release = () => worker.evaluate(() => {
  chrome.storage.local.get = globalThis.dpRead;
  for (const go of globalThis.dpHeld) go();
  globalThis.dpHeld = [];
});

/** The person's press on the one button up: their pointer brought onto it, at rest, then the click. */
async function press() {
  const box = await page.evaluate(() => {
    const r = document.querySelector(":root > div[popover]:popover-open").getBoundingClientRect();
    return {x: r.left + r.width / 2, y: r.top + r.height / 2};
  });
  await page.mouse.move(box.x, box.y, {steps: 6});
  await page.waitForTimeout(400);
  await page.mouse.click(box.x, box.y);
}

/** As YouTube goes to another video: a new address and a new player in the same document. */
const nextVideo = (address) => page.evaluate((to) => {
  history.pushState({}, "", to);
  const old = document.querySelector("#video");
  old.replaceWith(old.cloneNode(true));
}, address);

test("a question never answered: nothing is offered, one question at a time, and the next video in the same page gets its button back @ci", async () => {
  await page.waitForTimeout(KEPT_MS);
  await answers("never");
  for (let i = 0; i < 5; i++) await hoverVideo();
  await page.waitForTimeout(300);
  expect(await asked()).toBe(1);            // however much the pointer moves meanwhile
  expect(await shown()).toBe(0);            // and never the expired answer
  await release();
  await nextVideo("/watch?v=next");
  await page.waitForTimeout(DEADLINE_MS + KEPT_MS);
  expect(await shown()).toBe(0);            // no move of the person's since: nothing comes up by itself
  // A page's own events are not the person's: nothing asked, offered or sent.
  await page.evaluate(() => {
    const video = document.querySelector("#video"), box = video.getBoundingClientRect();
    video.dispatchEvent(new PointerEvent("pointermove", {bubbles: true, composed: true, clientX: box.x + 30, clientY: box.y + 30}));
  });
  await page.waitForTimeout(300);
  expect(await shown()).toBe(0);
  await hoverVideo();
  await expect.poll(shown).toBe(1);
  expect(await page.evaluate(() => window.sameDocument)).toBe(true);
  await press();
  await expect.poll(() => dp.state.jobs.length).toBe(1);
  expect(dp.state.jobs[0].body.source).toEqual({kind: "links", links: [`${site.base}/watch?v=next`]});
});

test("a refusal is answered as nothing to offer, at once, and the button is back once the background can say", async () => {
  await page.waitForTimeout(KEPT_MS);
  await answers("refused");
  expect(await worker.evaluate(() => chrome.storage.local.get("settings").then(() => "read", () => "refused"))).toBe("refused");
  await hoverVideo();
  await expect.poll(asked).toBe(1);
  await page.waitForTimeout(300);
  expect(await shown()).toBe(0);
  await release();
  // Well before the deadline would have ended an open question: the refusal itself was the answer.
  await page.waitForTimeout(KEPT_MS);
  await hoverVideo();
  await expect.poll(shown, {timeout: 1_500}).toBe(1);
});

test("a late answer brings nothing up for a visit, a pointer or an address that is over; the person's next move does", async () => {
  test.setTimeout(60_000);
  // The person left the page while it was asked.
  await page.waitForTimeout(KEPT_MS);
  await answers("held");
  await hoverVideo();
  await expect.poll(asked).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await release();
  await page.waitForTimeout(500);
  expect(await shown()).toBe(0);
  await hoverVideo();
  await expect.poll(shown).toBe(1);
  // The page went to another address, its player replaced, while it was asked.
  await page.mouse.move(1, 1, {steps: 3});
  await page.waitForTimeout(KEPT_MS);
  await answers("held");
  await hoverVideo();
  await expect.poll(asked).toBe(1);
  await nextVideo("/watch?v=other");
  await release();
  await page.waitForTimeout(500);
  expect(await shown()).toBe(0);
  await hoverVideo();
  await expect.poll(shown).toBe(1);
  // Another address with the same player kept, as YouTube keeps its video element: only the address says it is over.
  await page.mouse.move(1, 1, {steps: 3});
  await page.waitForTimeout(KEPT_MS);
  await answers("held");
  await hoverVideo();
  await expect.poll(asked).toBe(1);
  await page.evaluate(() => history.pushState({}, "", "/watch?v=kept"));
  await release();
  await page.waitForTimeout(500);
  expect(await shown()).toBe(0);
  await hoverVideo();
  await expect.poll(shown).toBe(1);
  // Answered after its deadline: that answer is nobody's.
  await page.mouse.move(1, 1, {steps: 3});
  await page.waitForTimeout(KEPT_MS);
  await answers("held");
  await hoverVideo();
  await expect.poll(asked).toBe(1);
  await page.waitForTimeout(DEADLINE_MS);
  await release();
  await hoverVideo();
  await page.waitForTimeout(500);
  expect(await shown()).toBe(0);
  expect(dp.state.jobs).toEqual([]);
});
