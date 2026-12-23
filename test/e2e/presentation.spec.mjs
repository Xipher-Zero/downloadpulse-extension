// SPDX-License-Identifier: GPL-2.0-or-later
// 1.0.14 presentation, in Chromium with the extension loaded, against fake DownloadPulses (one on
// 127.0.0.1:8095). Same port rule as the other specs (local.mjs).
//   1. Opening the popup shows each server's last known status at once (never "checking" once a
//      look has answered), dots change only when the answer does, a breathing dot keeps its phase.
//   2-3. The Sent Downloads list and Settings share one scrollbar: the native width, inside the
//      content, the palette's neutral colours; Settings scrolls under the header, never the popup.
//   4. Settings' connection values stay on one line, cut with an ellipsis, whole in their tooltip.
//   5. Settings' three form fields are centred in their section at their own sizes, text start-aligned.
// Sending, hover buttons, credentials and verification are untouched (their own specs).
import {test, expect, chromium} from "@playwright/test";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");

test.beforeAll(requireLocalPortFree);

let dp, others, context, profile, base, popup, copies;

test.beforeEach(async () => {
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  others = [];
  copies = [];
});

test.afterEach(async () => {
  await context?.close();
  await rm(profile, {recursive: true, force: true});
  for (const dir of copies) await rm(dir, {recursive: true, force: true});
  await dp.close();
  for (const fake of others) await fake.close();
});

/** As servers.spec.mjs: the extension, "downloads" granted at load when asked (its prompt can't be answered). */
async function launch({granted = false} = {}) {
  let dir = EXT;
  if (granted) {
    dir = await mkdtemp(join(tmpdir(), "dp-ext-look-build-"));
    copies.push(dir);
    await cp(EXT, dir, {recursive: true});
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
    manifest.permissions = [...manifest.permissions, "downloads"];
    delete manifest.optional_permissions;
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  }
  profile = await mkdtemp(join(tmpdir(), "dp-ext-look-"));
  context = await chromium.launchPersistentContext(profile, {
    // The popup's own size; scrollbars shown (headless hides them by default).
    channel: "chromium", headless: true, viewport: {width: 360, height: 600}, ignoreDefaultArgs: ["--hide-scrollbars"],
    args: [...LOCAL_ARGS, `--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  base = `chrome-extension://${new URL(worker.url()).host}`;
  popup = await context.newPage();
  await popup.goto(`${base}/popup/popup.html`);
}

async function connectFirst() {
  await popup.getByRole("button", {name: "Connect to DownloadPulse", exact: true}).click();
  await popup.getByRole("button", {name: "Agree and continue"}).click();
  await popup.getByRole("button", {name: "Connect", exact: true}).click();
  await expect(popup.getByTestId("code")).toBeVisible();
  dp.answer("approved");
  await popup.getByRole("button", {name: "Not now"}).click({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
}

async function addServer(fake) {
  await popup.getByTestId("add-server").click();
  await expect(popup.locator('section[data-state="not_found"]')).toBeVisible({timeout: 10_000});
  await popup.getByLabel("Server address").filter({visible: true}).fill(`http://localhost:${fake.port}`);
  await popup.getByRole("button", {name: "Connect to server"}).click();
  await expect(popup.getByTestId("code")).toBeVisible();
  fake.answer("approved");
  await expect(popup.locator('section[data-state="connected"]')).toBeVisible({timeout: 15_000});
}

async function withServers(count, options = {}) {
  await launch(options);
  await connectFirst();
  for (let index = 1; index < count; index++) {
    const fake = await fakeDownloadPulse();
    others.push(fake);
    await addServer(fake);
  }
  await expect(popup.getByTestId("dots").locator(".dp-conn__dot")).toHaveCount(count);
}

async function addJobs(count) {
  const field = popup.locator("#quick"), add = popup.locator(".dp-quick").getByRole("button", {name: "Add", exact: true});
  const jobs = popup.getByTestId("jobs");
  const start = await jobs.locator("li").count();
  for (let i = 1; i <= count; i++) {
    await field.fill(`https://example.com/files/file-${start + i}.zip`);
    await add.click();
    await expect(jobs.locator("li")).toHaveCount(start + i);
  }
}

/** From the content's inline end to the scrollbar's inline start, in ``selector`` (it must show one). */
function gapToBar(selector, content) {
  return popup.locator(selector).evaluate((el, child) => {
    const style = getComputedStyle(el);
    const rtl = style.direction === "rtl";
    const [start, end] = [parseFloat(style.borderLeftWidth), parseFloat(style.borderRightWidth)];
    const bar = el.offsetWidth - el.clientWidth - start - end;
    if (bar <= 0) return "no scrollbar";
    const box = el.getBoundingClientRect();
    const item = el.querySelector(child).getBoundingClientRect();
    // The scrollbar is at the inline end: right in LTR, left in RTL (where clientLeft includes it).
    return Math.round(rtl ? item.left - (box.left + start + bar) : box.right - end - bar - item.right);
  }, content);
}

async function openSettings() {
  await popup.getByRole("button", {name: "Settings"}).click();
  await expect(popup.locator("#connection-title")).toBeVisible();
}

const reach = () => popup.getByTestId("reach");

// ── 1. connection status continuity ───────────────────────────────────────────────────────

test("reopening the popup shows the last known status at once, even after it has aged; checking only before the first look", async () => {
  test.setTimeout(120_000);
  await withServers(2);
  await expect(reach()).toHaveAttribute("data-reach", "ok", {timeout: 15_000});
  // Every look, aged well past the popup's 15 s freshness (the look the popup starts answers later).
  await popup.evaluate(async () => {
    const all = await chrome.storage.session.get(null);
    const aged = Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith("reach@"))
      .map(([key, value]) => [key, {...value, at: Date.now() - 600_000}]));
    if (Object.keys(aged).length !== 2) throw new Error(`expected 2 looks, found ${Object.keys(aged).length}`);
    await chrome.storage.session.set(aged);
  });
  // A fresh popup, watched from its first script: what the status says when the view first shows.
  const next = await context.newPage();
  await next.addInitScript(() => {
    window.__seen = [];
    new MutationObserver(() => {
      const view = document.querySelector('section[data-state="connected"]');
      const status = document.querySelector('[data-testid="reach"]');
      if (view && !view.hidden && status) {
        window.__seen.push([status.dataset.reach, ...[...document.querySelectorAll('[data-testid="dots"] .dp-conn__dot')]
          .map((dot) => dot.dataset.reach ?? "none")].join(" "));
      }
    }).observe(document, {subtree: true, attributes: true, childList: true});
  });
  await next.goto(`${base}/popup/popup.html`);
  await expect(next.getByTestId("reach")).toHaveAttribute("data-reach", "ok");
  const seen = await next.evaluate(() => window.__seen);
  expect(seen.length).toBeGreaterThan(0);
  for (const state of seen) expect(state).toBe("ok ok ok");
  await expect(next.getByTestId("reach-text")).toHaveText("Connected");
  await next.close();
});

test("a server that stops answering and comes back changes its dot then, and only then; a breathing dot keeps its element and phase", async () => {
  test.setTimeout(150_000);
  await withServers(2);
  const [second] = others;
  await expect(reach()).toHaveAttribute("data-reach", "ok", {timeout: 15_000});
  // A download moving on this computer's server: its dots breathe.
  await addJobs(1);
  const id = [...dp.state.views.keys()][0];
  dp.setJob(id, {phase: "processing", reason: "downloading", progress: {percent: 10, effective: {percent: 10}}});
  await popup.getByRole("button", {name: "Connection details"}).click();
  const summaryDot = popup.getByTestId("dots").locator(".dp-conn__dot").first();
  const blockDot = popup.locator('li.dp-server[data-server="http://127.0.0.1:8095"] .dp-server__dot');
  await expect(summaryDot).toHaveAttribute("data-active", "true", {timeout: 15_000});
  await expect(blockDot).toHaveAttribute("data-active", "true");
  // Mark the elements; count every change to a dot's reach.
  const phases = await popup.evaluate(() => {
    window.__marked = [...document.querySelectorAll(".dp-conn__dot, .dp-server__dot")];
    window.__changes = 0;
    new MutationObserver((records) => { window.__changes += records.length; })
      .observe(document.body, {subtree: true, attributes: true, attributeFilter: ["data-reach"]});
    return window.__marked.map((dot) => dot.style.animationDelay);
  });
  // Several refreshes (the popup redraws the status every 5 s and pokes the background every 4 s).
  await popup.waitForTimeout(11_000);
  expect(await popup.evaluate(() => window.__changes)).toBe(0);
  expect(await popup.evaluate(() => window.__marked.every((dot) => dot.isConnected))).toBe(true);
  expect(await popup.evaluate(() => window.__marked.map((dot) => dot.style.animationDelay))).toEqual(phases);
  // The second server stops answering: its dots, and the summary, say so.
  second.state.down = true;
  await expect(reach()).toHaveAttribute("data-reach", "partial", {timeout: 30_000});
  await expect(popup.getByTestId("reach-text")).toHaveText("1 of 2 connected");
  await expect(popup.locator(`li.dp-server[data-server="http://localhost:${second.port}"] .dp-server__dot`)).toHaveAttribute("data-reach", "unreachable");
  // ... and comes back.
  second.state.down = false;
  await expect(reach()).toHaveAttribute("data-reach", "ok", {timeout: 30_000});
  await expect(popup.getByTestId("reach-text")).toHaveText("Connected");
  // Through all of it, the breathing dot of the first server is the same element, in the same phase.
  expect(await popup.evaluate(() => window.__marked[0].isConnected && window.__marked[0].dataset.active)).toBe("true");
  expect(await popup.evaluate(() => window.__marked[0].style.animationDelay)).toBe(phases[0]);
});

// ── 2-3. the shared scrollbar ───────────────────────────────────────────────────────────────

const scroller = async (selector) => { await popup.mouse.move(180, 20); return popup.evaluate((sel) => {
  const el = document.querySelector(sel);
  const r = el.getBoundingClientRect();
  const thumb = getComputedStyle(el, "::-webkit-scrollbar-thumb");
  const track = getComputedStyle(el, "::-webkit-scrollbar-track");
  return {scrolls: el.scrollHeight > el.clientHeight + 1, bar: el.offsetWidth - el.clientWidth - (parseFloat(getComputedStyle(el).borderLeftWidth) || 0) * 2,
          right: r.right, left: r.left, top: r.top, bottom: r.bottom, sideways: el.scrollWidth > el.clientWidth,
          thumb: thumb.backgroundColor, track: track.backgroundColor, radius: thumb.borderTopLeftRadius,
          accent: getComputedStyle(document.documentElement).getPropertyValue("--dp-accent-purple").trim(),
          page: document.scrollingElement.scrollHeight, view: innerHeight};
}, selector); };

test("the list and Settings scroll on their own, with one scrollbar: the native width, inside the content, neutral palette colours", async () => {
  test.setTimeout(150_000);
  await withServers(1, {granted: true});
  // Short: no scrollbar at all.
  await addJobs(2);
  const short = await scroller('[data-testid="jobs"]');
  expect(short.scrolls).toBe(false);
  expect(short.bar).toBe(0);
  // Overflowing: the list scrolls, the popup doesn't; the bar is the native 15px, rounded, not the accent.
  await addJobs(10);
  const list = await scroller('[data-testid="jobs"]');
  expect(list.scrolls).toBe(true);
  expect(list.bar).toBe(15);
  expect(list.page).toBeLessThanOrEqual(600);
  expect(list.radius).toBe("999px");
  for (const colour of [list.thumb, list.track]) expect(colour).not.toBe("rgba(0, 0, 0, 0)");
  // Settings: its own scroller under the header, the same bar at the same right edge, never sideways.
  await openSettings();
  await popup.getByTestId("capture-setting").check();
  await expect(popup.getByTestId("capture-options")).toBeVisible();
  const settings = await scroller('[data-view="settings"]');
  expect(settings.scrolls).toBe(true);
  expect(settings.sideways).toBe(false);
  expect(settings.bar).toBe(15);
  expect(settings.page).toBeLessThanOrEqual(600);
  expect(settings.right).toBeCloseTo(list.right, 0);
  expect(settings.bottom).toBeLessThanOrEqual(600);
  expect({thumb: settings.thumb, track: settings.track, radius: settings.radius}).toEqual({thumb: list.thumb, track: list.track, radius: list.radius});
  // EC01: 6px between what scrolls and its scrollbar, the list's and Settings', either way round.
  for (const dir of ["ltr", "rtl"]) {
    await popup.evaluate((value) => { document.documentElement.dir = value; }, dir);
    for (const [selector, content] of [['[data-view="settings"]', ':scope > section:not([hidden])']]) {
      expect(await gapToBar(selector, content), `${selector} ${dir}`).toBe(6);
    }
  }
  await popup.getByRole("button", {name: "Back"}).click();
  for (const dir of ["ltr", "rtl"]) {
    await popup.evaluate((value) => { document.documentElement.dir = value; }, dir);
    expect(await gapToBar('[data-testid="jobs"]', ':scope > li'), `list ${dir}`).toBe(6);
  }
  await popup.evaluate(() => { document.documentElement.dir = "ltr"; });
  await openSettings();
  // The header stays where it was while Settings scrolls.
  const header = () => popup.getByRole("button", {name: "Back"}).boundingBox();
  const before = await header();
  await popup.locator('[data-view="settings"]').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  expect(await header()).toEqual(before);
  await expect(popup.getByTestId("settings-privacy-policy")).toBeInViewport();
});

test("the scrollbar takes each palette's neutral colours, never its accent", async () => {
  test.setTimeout(150_000);
  await withServers(1);
  await addJobs(12);
  const seen = new Set();
  for (const [mode, palette] of [["dark", "debridpulse-dark"], ["light", "debridpulse-light"], ["dark", "dracula"], ["light", "gruvbox-light"]]) {
    dp.state.appearance = {mode, dark_palette: mode === "dark" ? palette : "debridpulse-dark", light_palette: mode === "light" ? palette : "debridpulse-light"};
    await popup.evaluate((value) => chrome.storage.local.set({appearance: value}), dp.state.appearance);
    await expect.poll(() => popup.evaluate(() => document.documentElement.dataset.mode)).toBe(mode);
    const bar = await scroller('[data-testid="jobs"]');
    const accent = await popup.evaluate(() => {
      const probe = document.createElement("span");
      probe.style.color = "var(--dp-accent-purple)";
      document.body.append(probe);
      const colour = getComputedStyle(probe).color;
      probe.remove();
      return colour;
    });
    expect(bar.thumb).not.toBe(accent);
    expect(bar.track).not.toBe(accent);
    seen.add(`${bar.thumb}|${bar.track}`);
  }
  expect(seen.size).toBe(4);       // each palette its own
});

// ── 4. single-line connection values ─────────────────────────────────────────────────────────

test("Settings' connection values: one line each, cut with an ellipsis, the whole value in the tooltip", async () => {
  test.setTimeout(120_000);
  await withServers(1);
  await openSettings();
  const facts = popup.locator('[data-connection="connected"] .dp-facts dd');
  await expect(facts).toHaveCount(3);
  // The rows are in the page before their values are: each value and its tooltip, written together, are read together.
  await expect.poll(() => facts.evaluateAll((dds) => dds.map((dd) => dd.textContent !== "" && dd.title === dd.textContent))).toEqual([true, true, true]);
  await expect(popup.getByTestId("settings-server")).toHaveAttribute("title", "Locally installed instance");
  const rows = () => popup.locator('[data-connection="connected"] .dp-facts > div').evaluateAll((divs) => divs.map((div) => Math.round(div.getBoundingClientRect().height)));
  const heights = await rows();
  // A long address (as a remote server's would be): still one line, the row as tall as the others.
  const long = "https://downloadpulse.a-very-long-subdomain.example-household-network.internal:8443";
  await popup.getByTestId("settings-server").evaluate((dd, text) => { dd.textContent = text; dd.title = text; }, long);
  const server = await popup.getByTestId("settings-server").evaluate((dd) => ({
    lines: Math.round(dd.getBoundingClientRect().height / parseFloat(getComputedStyle(dd).lineHeight)),
    cut: dd.scrollWidth > dd.clientWidth, ellipsis: getComputedStyle(dd).textOverflow, text: dd.textContent}));
  expect(server).toEqual({lines: 1, cut: true, ellipsis: "ellipsis", text: long});
  expect(await rows()).toEqual(heights);
  expect((await scroller('[data-view="settings"]')).sideways).toBe(false);
});

test("with several servers, each Settings block's values are single lines with their whole value as the tooltip", async () => {
  test.setTimeout(120_000);
  await withServers(2);
  await openSettings();
  const facts = popup.getByTestId("settings-servers").locator(".dp-facts dd");
  await expect(facts).toHaveCount(6);
  for (const dd of await facts.all()) {
    expect(await dd.getAttribute("title")).toBe(await dd.textContent());
    expect(await dd.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("nowrap");
  }
});

// ── 5. centred form fields ───────────────────────────────────────────────────────────────────

const fields = () => popup.evaluate(() => {
  const group = (el) => el.closest(".dp-settings__group").getBoundingClientRect();
  const box = (el) => el.getBoundingClientRect();
  const site = document.querySelector("#site").closest("form"), min = document.querySelector("[data-capture-min]"),
    types = document.querySelector("[data-capture-types]");
  return [site, min, types].map((el) => {
    const g = group(el), b = box(el), input = el.matches("input") ? el : el.querySelector("input");
    return {offset: Math.round(((b.left + b.right) / 2 - (g.left + g.right) / 2) * 2) / 2, width: Math.round(b.width),
            align: getComputedStyle(input).textAlign, group: Math.round(g.width)};
  });
});

test("Settings' three form fields are centred in their section, at their sizes, their text start-aligned (left-to-right and right-to-left)", async () => {
  test.setTimeout(120_000);
  await withServers(1, {granted: true});
  await openSettings();
  await popup.getByTestId("capture-setting").check();
  await expect(popup.getByTestId("capture-options")).toBeVisible();
  const ltr = await fields();
  const ch9 = await popup.evaluate(() => {
    const probe = document.createElement("input");
    probe.type = "number";
    probe.style.inlineSize = "9ch";
    document.querySelector("[data-capture-min]").parentElement.append(probe);
    const width = Math.round(probe.getBoundingClientRect().width);
    probe.remove();
    return width;
  });
  for (const field of ltr) {
    expect(Math.abs(field.offset)).toBeLessThanOrEqual(1);
    expect(field.align).toBe("start");
  }
  // Their sizes: the two text fields the section's width less the indent, the size field 9ch.
  expect(ltr[0].width).toBe(ltr[0].group - 22);
  expect(ltr[2].width).toBe(ltr[2].group - 22);
  expect(ltr[1].width).toBe(ch9);
  // Right to left: the same, mirrored.
  await popup.evaluate(() => { document.documentElement.dir = "rtl"; });
  const rtl = await fields();
  for (const [index, field] of rtl.entries()) {
    expect(Math.abs(field.offset)).toBeLessThanOrEqual(1);
    expect(field.align).toBe("start");
    expect(field.width).toBe(ltr[index].width);
  }
  // Typing still works as before.
  await popup.locator("#site").fill("example.org");
  await expect(popup.locator("#site")).toHaveValue("example.org");
});
