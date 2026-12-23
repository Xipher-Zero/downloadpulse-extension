// SPDX-License-Identifier: GPL-2.0-or-later
// A download's status line in the popup (1.0.21): "STATE · SPEED · ETA" beside the row's controls. With
// no room for all of it the estimate goes, with its dot; the state, the speed and the controls stay,
// whole. Measured as drawn, in the popup's own size. Same port rule as the other specs (local.mjs).
import {test, expect, chromium} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");
const MB = 1024 * 1024;

test.beforeAll(requireLocalPortFree);

let dp, context, profile, popup;

test.beforeEach(async () => {
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  dp.state.queueOrder = true;
  profile = await mkdtemp(join(tmpdir(), "dp-ext-line-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, viewport: {width: 360, height: 600}, ignoreDefaultArgs: ["--hide-scrollbars"],
    args: [...LOCAL_ARGS, `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup/popup.html`);
  await popup.getByRole("button", {name: "Connect to DownloadPulse", exact: true}).click();
  await popup.getByRole("button", {name: "Agree and continue"}).click();
  await popup.getByRole("button", {name: "Connect", exact: true}).click();
  await expect(popup.getByTestId("code")).toBeVisible();
  dp.answer("approved");
  await popup.getByRole("button", {name: "Not now"}).click({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
});

test.afterEach(async () => {
  await context.close();
  await rm(profile, {recursive: true, force: true});
  await dp.close();
});

const add = async (n) => {
  await popup.locator("#quick").fill(`https://example.com/files/file-${n}.zip`);
  await popup.locator(".dp-quick").getByRole("button", {name: "Add", exact: true}).click();
  await expect(popup.getByTestId("jobs").locator("li")).toHaveCount(n);
  return [...dp.state.views.keys()].at(-1);
};
const estimate = (seconds) => ({seconds, held: false, estimated: false, indeterminate: false});

/** The line as a person sees it: each text's boxes that are drawn (not clipped by the line), and the controls. */
const line = (id) => popup.locator(`li[data-job-id="${id}"]`).evaluate((row) => {
  const state = row.querySelector(".dp-job__state"), clip = state.getBoundingClientRect();
  let text = "", whole = true;
  const lines = new Set();
  const walk = document.createTreeWalker(state, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const range = document.createRange();
    for (let i = 0; i < node.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const box = range.getBoundingClientRect();
      const middle = (box.top + box.bottom) / 2;
      if (middle > clip.bottom || middle < clip.top) continue;
      text += node.data[i];
      if (box.width) lines.add(Math.round(middle / 6));
      if (box.left < clip.left - 1 || box.right > clip.right + 1) whole = false;
    }
  }
  const box = row.getBoundingClientRect();
  const buttons = [...row.querySelectorAll(".dp-job__controls button")].map((button) => button.getBoundingClientRect());
  return {text: text.replace(/[\u2066\u2069]/g, "").trim(), whole, lines: lines.size, height: Math.round(clip.height),
    controls: buttons.filter((b) => b.width >= 20 && b.left >= box.left && b.right <= box.right
      && (b.left >= clip.right - 1 || b.right <= clip.left + 1)).length};
});

const width = (px) => popup.setViewportSize({width: px, height: 600});

test("the estimate goes, with its dot, only where the line has no room for it; state, speed and controls stay whole @ci", async () => {
  test.setTimeout(90_000);
  const id = await add(1);
  dp.setJob(id, {phase: "processing", reason: "downloading", progress: {percent: 10, effective: {percent: 10}},
    estimate: estimate(252), bytes_per_second: Math.round(12.34 * MB)});
  await expect.poll(async () => (await line(id)).text).toBe("Downloading · 12.34 MB/s · ETA: 4:12");
  const full = await line(id);
  expect(full).toMatchObject({whole: true, lines: 1, controls: 2});
  // Every width between the popup's own and a very narrow one: whole at each, one change, and back the same way.
  const at = {};
  for (let px = 360; px >= 230; px -= 5) {
    await width(px);
    at[px] = await line(id);
    expect(at[px], `${px}px`).toMatchObject({whole: true, controls: 2});
    if (at[px].lines === 1) {
      expect(["Downloading · 12.34 MB/s · ETA: 4:12", "Downloading · 12.34 MB/s"], `${px}px`).toContain(at[px].text);
      expect(at[px].height).toBe(full.height);   // the row never grows for what is left out
    }
  }
  const compact = Object.keys(at).filter((px) => at[px].lines === 1 && at[px].text === "Downloading · 12.34 MB/s").map(Number);
  const complete = Object.keys(at).filter((px) => at[px].text.includes("ETA")).map(Number);
  expect(compact.length).toBeGreaterThan(0);
  expect(Math.min(...complete)).toBeGreaterThan(Math.max(...compact));
  // Live: at a compact width every speed keeps the same line, and none brings the estimate back.
  await width(Math.min(...compact));
  for (const [bps, shown] of [[500, "<1 KB/s"], [Math.round(99.99 * MB), "99.99 MB/s"], [null, "—"]]) {
    dp.setJob(id, {bytes_per_second: bps});
    await expect.poll(async () => (await line(id)).text).toContain(`Downloading · `);
    await expect(popup.locator(".dp-job__speed-value")).toHaveText(shown);
    expect(await line(id)).toMatchObject({whole: true, lines: 1, controls: 2, height: full.height});
    expect((await line(id)).text).not.toContain("ETA");
    expect((await line(id)).text).not.toMatch(/·$/);
  }
  // No room even for the state and the speed: they wrap, whole, and the controls stay.
  await width(170);
  const narrow = await line(id);
  expect(narrow).toMatchObject({whole: true, controls: 2});
  expect(narrow.lines).toBeGreaterThan(1);
  expect(narrow.text).toMatch(/^Downloading/);
  expect(narrow.text).not.toContain("ETA");
  await width(360);
  await expect.poll(async () => (await line(id)).text).toBe("Downloading · — · ETA: 4:12");
});

test("in the popup's own width: a movable row, the list's scrollbar, a long language and a long status", async () => {
  test.setTimeout(90_000);
  const ids = [];
  for (let n = 1; n <= 7; n++) ids.push(await add(n));
  dp.state.queue = ids.slice();
  for (const id of ids) {
    dp.setJob(id, {phase: "processing", reason: "downloading", progress: {percent: 10, effective: {percent: 10}},
      estimate: estimate(45_296), bytes_per_second: Math.round(99.99 * MB)});
  }
  dp.setJob(ids[1], {reason: "operator_attention", actionability: "operator", estimate: null, bytes_per_second: null});
  await expect(popup.locator(".dp-job--movable").first()).toBeVisible({timeout: 15_000});
  expect(await popup.getByTestId("jobs").evaluate((list) => list.offsetWidth > list.clientWidth)).toBe(true);
  // Movable, beside a scrollbar: 12:34:56 has no room here.
  await expect.poll(async () => (await line(ids[0])).text).toBe("Downloading · 99.99 MB/s");
  expect(await line(ids[0])).toMatchObject({whole: true, lines: 1, controls: 2});
  const long = await line(ids[1]);
  expect(long.whole).toBe(true);
  expect(long.controls).toBeGreaterThan(0);
  expect(long.text).toBe(await popup.locator(`li[data-job-id="${ids[1]}"] .dp-job__status`).textContent());
  // The widest words of the extension's languages, and right to left.
  for (const [lang, dir] of [["fr", "ltr"], ["it", "ltr"], ["bg", "ltr"], ["ar", "rtl"]]) {
    const words = await popup.evaluate(async ([lang, dir]) => {
      const catalog = await (await fetch(`/_locales/${lang}/messages.json`)).json();
      chrome.i18n.getUILanguage = () => lang;
      chrome.i18n.getMessage = (key, substitutions = []) => (catalog[key]?.message ?? "").replace(/\$([A-Za-z_]+)\$/g, (_, name) =>
        (catalog[key].placeholders?.[name.toLowerCase()]?.content ?? "").replace(/\$(\d)/, (__, n) => substitutions[Number(n) - 1] ?? ""));
      document.documentElement.lang = lang;
      document.documentElement.dir = dir;
      return catalog.jobDownloading.message;
    }, [lang, dir]);
    for (const id of ids) dp.setJob(id, {progress: {percent: 11, effective: {percent: 11}}});
    await expect.poll(async () => (await line(ids[0])).text, {timeout: 15_000}).toContain(words);
    expect(await line(ids[0]), lang).toMatchObject({whole: true, controls: 2});
    expect((await line(ids[0])).text, lang).not.toMatch(/·$/);
  }
});
