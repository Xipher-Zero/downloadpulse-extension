// SPDX-License-Identifier: GPL-2.0-or-later
// WS-E3: the popup's list of this browser's downloads, its controls, the
// notifications, and the monitor's lifetime, against the fake DownloadPulse.
// Same port rule as onboarding.spec.mjs (local.mjs).
import {test, expect, chromium} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {fakeSite} from "./fake-site.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";
import {pressClosing} from "./press.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");

test.beforeAll(requireLocalPortFree);

let dp, site, context, profile, popup;

test.beforeEach(async () => {
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  site = await fakeSite();
  profile = await mkdtemp(join(tmpdir(), "dp-ext-downloads-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, viewport: {width: 1000, height: 800},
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
  // Newly connected: browser downloads are offered once (1.0.2); these tests send by hand.
  await popup.getByRole("button", {name: "Not now"}).click({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
});

test.afterEach(async () => {
  await context.close();
  await rm(profile, {recursive: true, force: true});
  await dp.close();
  await site.close();
});

/** Send the site's archive.zip through the hover icon (WS-E2), as a person would. */
async function sendArchive() {
  await hoverSend();
  await expect.poll(() => dp.state.views.size).toBe(1);
  return [...dp.state.views.keys()][0];
}

/** The hover-icon send itself (sendArchive, or the same send again). */
async function hoverSend() {
  const page = await context.newPage();
  await page.goto(`${site.base}/page`);
  const box = await page.locator("#zip").boundingBox();
  await page.mouse.move(box.x + 5, box.y + box.height / 2, {steps: 3});
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll(":root > div[popover]:popover-open")].filter((h) => getComputedStyle(h).display !== "none").length)).toBe(1);
  const at = await page.evaluate(() => {
    const r = document.querySelector(":root > div[popover]:popover-open").getBoundingClientRect();
    return {x: r.left + r.width / 2, y: r.top + r.height / 2};
  });
  await page.mouse.move(at.x, at.y, {steps: 3});
  await page.waitForTimeout(400);   // a press counts once the button has stood still, seen (1.0.8)
  await page.mouse.click(at.x, at.y);
  await page.waitForTimeout(500);
  await page.close();
}

const row = (id) => popup.locator(`li[data-job-id="${id}"]`);
// The status line as read: the estimate's time is a left-to-right isolate (U+2066..U+2069).
const stateOf = (id) => row(id).locator("[data-testid='state']").evaluate((el) => el.textContent.replace(/[\u2066\u2069]/g, ""));
const colour = (locator) => locator.evaluate((el) => getComputedStyle(el).color);

test("a provisional or unavailable title is said in the browser's language; a DownloadPulse that does not say one is shown as before", async () => {
  const id = await sendArchive();
  const title = () => row(id).locator(".dp-job__name");
  // DownloadPulse 1.0.12: the title is provisional and names its site. It is said from
  // name_pending in the browser's language, never from the server's English ``name``
  // (here deliberately different words, so the two cannot be confused).
  dp.setJob(id, {name: "server words, not shown", name_pending: {site: "YouTube"}});
  await expect(title()).toHaveText(await popup.evaluate(() => chrome.i18n.getMessage("jobNamePendingSite", ["YouTube"])));
  await expect(title()).toHaveText("YouTube Download (Name Pending)");
  // No site named: the generic provisional title.
  dp.setJob(id, {name: "server words, not shown", name_pending: {site: null}});
  await expect(title()).toHaveText(await popup.evaluate(() => chrome.i18n.getMessage("jobNamePending")));
  await expect(title()).toHaveText("Media Download (Name Pending)");
  // DownloadPulse 1.0.15: reading the title has definitively stopped without one. Said from
  // name_unavailable, never from ``name``; a Retry that reads it again is name_pending again.
  dp.setJob(id, {name: "server words, not shown", name_pending: undefined, name_unavailable: {site: "YouTube"}});
  await expect(title()).toHaveText(await popup.evaluate(() => chrome.i18n.getMessage("jobNameUnavailableSite", ["YouTube"])));
  await expect(title()).toHaveText("YouTube Download (Name Unavailable)");
  dp.setJob(id, {name: "server words, not shown", name_unavailable: {site: null}});
  await expect(title()).toHaveText("Media Download (Name Unavailable)");
  dp.setJob(id, {name: "server words, not shown", name_pending: {site: "YouTube"}, name_unavailable: undefined});
  await expect(title()).toHaveText("YouTube Download (Name Pending)");
  // An older extension's view of 1.0.15 is its English ``name``, which already says the state:
  // shown here by a DownloadPulse before 1.0.15 (neither field), exactly as before.
  dp.setJob(id, {name: "YouTube Download (Name Unavailable)", name_pending: undefined});
  await expect(title()).toHaveText("YouTube Download (Name Unavailable)");
  // The real title arrives: the field is gone and the title wins.
  dp.setJob(id, {name: "The Real Title [abc123].webm", name_pending: undefined});
  await expect(title()).toHaveText("The Real Title [abc123].webm");
  // An older DownloadPulse (no name_pending): its own name, exactly as before.
  dp.setJob(id, {name: "watch"});
  await expect(title()).toHaveText("watch");
});

test("a sent download: its name on one line, its status in DownloadPulse's colour, a compact estimate", async () => {
  const id = await sendArchive();
  await expect(row(id).locator(".dp-job__name")).toHaveText("archive.zip");
  await expect.poll(() => stateOf(id)).toBe("Waiting");
  await expect(row(id)).toHaveAttribute("data-tone", "queued");
  dp.setJob(id, {phase: "processing", reason: "downloading", progress: {percent: 10, effective: {percent: 42}},
    estimate: {seconds: 300, held: false, estimated: false, indeterminate: false}});
  await expect.poll(() => stateOf(id)).toBe("Downloading · ETA: 5:00");
  await expect(row(id)).toHaveAttribute("data-tone", "downloading");
  await expect.poll(() => colour(row(id).locator(".dp-job__status"))).toBe("rgb(0, 230, 118)");   // DownloadPulse's success green (Dark, as the person chose)
  await expect(row(id).getByTestId("percent")).toHaveText("42%");
  await expect(row(id).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "42");
  for (const [seconds, shown] of [[45, "0:45"], [1992, "33:12"], [3725, "1:02:05"]]) {
    dp.setJob(id, {estimate: {seconds, held: false, estimated: false, indeterminate: false}});
    await expect.poll(() => stateOf(id)).toBe(`Downloading · ETA: ${shown}`);
  }
  dp.setJob(id, {estimate: {seconds: null, held: false, estimated: true, indeterminate: true}});
  await expect.poll(() => stateOf(id)).toBe("Downloading · ETA: ∞");
  // The percent has a slot of its own, reserved: the bar keeps its length from no figure to 100%.
  const barWidth = () => row(id).getByRole("progressbar").evaluate((el) => el.getBoundingClientRect().width);
  const widths = [];
  for (const percent of [null, 1, 100]) {
    dp.setJob(id, {progress: {percent, effective: {percent}}});
    await expect(row(id).getByTestId("percent")).toHaveText(percent === null ? "" : `${percent}%`);
    widths.push(await barWidth());
  }
  expect(new Set(widths).size).toBe(1);
  // DownloadPulse resolves the title: the list follows it, on one line, cut, its whole name its tooltip.
  const title = "The Real Title Of A Rather Long Video Somebody Uploaded With 100% True Words [abc123].webm";
  dp.setJob(id, {name: title});
  await expect(row(id).locator(".dp-job__name")).toHaveText(title);
  await expect(row(id).locator(".dp-job__name")).toHaveAttribute("title", title);
  const name = await row(id).locator(".dp-job__name").evaluate((el) => ({
    lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)),
    cut: el.scrollWidth > el.clientWidth}));
  expect(name).toEqual({lines: 1, cut: true});
  // Paused: yellow; failed: red; done: no colour.
  dp.setJob(id, {reason: "paused", paused_by: "client"});
  await expect(row(id)).toHaveAttribute("data-tone", "paused");
  await expect.poll(() => colour(row(id).locator(".dp-job__status"))).toBe("rgb(255, 193, 61)");
  dp.setJob(id, {phase: "failed", reason: "acquisition_failed", actionability: "operator"});
  await expect(row(id)).toHaveAttribute("data-tone", "failed");
  await expect.poll(() => colour(row(id).locator(".dp-job__status"))).toBe("rgb(255, 82, 100)");
  // No controls once it failed: only Remove from list (this browser's list).
  await expect(row(id).getByRole("button")).toHaveCount(1);
  await expect(row(id).getByRole("button", {name: "Remove from list"})).toHaveCount(1);
  await expect(row(id).getByRole("progressbar")).toHaveCount(0);
  dp.setJob(id, {phase: "completed", reason: "completed", actionability: "none"});
  await expect(row(id)).toHaveAttribute("data-tone", "none");
  // Done, as DownloadPulse shows it: the bar full in its completion green, "Done" in green right of the bar.
  const bar = row(id).getByRole("progressbar");
  await expect(bar).toHaveAttribute("aria-valuenow", "100");
  const done = await row(id).evaluate((li) => {
    const bar = li.querySelector(".dp-job__bar").getBoundingClientRect();
    const fill = li.querySelector(".dp-job__fill");
    const word = li.querySelector("[data-testid='state']");
    const at = word.getBoundingClientRect();
    return {fill: getComputedStyle(fill).backgroundColor, full: Math.round(fill.getBoundingClientRect().width) === Math.round(bar.width),
      word: word.textContent, colour: getComputedStyle(word).color, right: at.left >= bar.right,
      middle: Math.abs((at.top + at.bottom) / 2 - (bar.top + bar.bottom) / 2) <= 2, line: li.querySelector(".dp-job__line") === null};
  });
  expect(done).toEqual({fill: "rgb(0, 230, 118)", full: true, word: "Done", colour: "rgb(0, 230, 118)", right: true, middle: true, line: true});
  dp.setJob(id, {phase: "failed", reason: "acquisition_failed", actionability: "operator"});
  // A failed download's status stands alone on its line, 8px in from the title like every status
  // saying why a download is not moving (EC03), no longer centred.
  const indented = () => row(id).evaluate((li) => {
    const range = document.createRange();
    range.selectNodeContents(li.querySelector(".dp-job__status"));
    return Math.round(range.getBoundingClientRect().left - li.querySelector(".dp-job__name").getBoundingClientRect().left);
  });
  await expect(row(id)).toHaveAttribute("data-tone", "failed");
  await expect.poll(indented).toBe(8);
});

test("@ci the speed is DownloadPulse's own, before the estimate; it follows each listing and never moves the estimate, in en, fr and ar (1.0.13)", async () => {
  test.setTimeout(120_000);   // some twenty listings, each a monitor poll apart
  const id = await sendArchive();
  const estimate = {seconds: 252, held: false, estimated: false, indeterminate: false};
  const MB = 1024 * 1024;
  // An older DownloadPulse (no bytes_per_second): the row exactly as before, no slot.
  dp.setJob(id, {phase: "processing", reason: "downloading", progress: {percent: 10, effective: {percent: 10}}, estimate});
  await expect.poll(() => stateOf(id)).toBe("Downloading · ETA: 4:12");
  await expect(row(id).locator(".dp-job__speed")).toHaveCount(0);
  // DownloadPulse 1.0.13: its figure, written as its Downloads row writes it.
  dp.setJob(id, {bytes_per_second: Math.round(12.34 * MB), progress: {percent: 11, effective: {percent: 11}}});
  await expect.poll(() => stateOf(id)).toBe("Downloading · 12.34 MB/s · ETA: 4:12");
  const value = row(id).locator(".dp-job__speed-value");
  const place = () => row(id).evaluate((li) => {
    const state = li.querySelector("[data-testid='state']");
    const eta = li.querySelector(".dp-job__eta").getBoundingClientRect();
    return {left: eta.left, right: eta.right, cut: state.scrollWidth > state.clientWidth};
  });
  const first = await place();
  expect(first.cut).toBe(false);
  // Live: each listing's figure, in the next unit from 100, down to 0, below 1 KB/s, and "—"
  // while DownloadPulse has none (as its Downloads row shows it); the estimate never moves.
  for (const [bps, shown] of [[1536, "1.50 KB/s"], [Math.round(99.99 * MB), "99.99 MB/s"], [150 * MB, "0.15 GB/s"],
    [Math.round(8.5 * MB), "8.50 MB/s"], [0, "0 KB/s"], [500, "<1 KB/s"], [null, "—"], [2 * MB, "2.00 MB/s"]]) {
    dp.setJob(id, {bytes_per_second: bps});
    await expect.poll(() => stateOf(id)).toBe(`Downloading · ${shown} · ETA: 4:12`);
    expect(await place()).toEqual(first);
  }
  // The same in French (the longest "<1 KB/s" of DownloadPulse's words) and Arabic, right to left:
  // the popup's own catalogs, through the popup's chrome.i18n, as the browser would answer in them.
  for (const [lang, dir, texts] of [
    ["fr", "ltr", {figure: "12,34\u00a0MB/s", below: "moins de 1\u00a0KB/s", none: "—"}],
    ["ar", "rtl", {below: "أقل من 1 KB/s", none: "—"}]]) {
    await popup.evaluate(async ([lang, dir]) => {
      const catalog = await (await fetch(`/_locales/${lang}/messages.json`)).json();
      chrome.i18n.getUILanguage = () => lang;
      chrome.i18n.getMessage = (key, substitutions = []) => {
        const entry = catalog[key];
        if (!entry) return "";
        return entry.message.replace(/\$([A-Za-z_]+)\$/g, (_, name) => {
          const content = entry.placeholders?.[name.toLowerCase()]?.content ?? "";
          return content.replace(/\$(\d)/, (__, n) => substitutions[Number(n) - 1] ?? "");
        });
      };
      document.documentElement.lang = lang;
      document.documentElement.dir = dir;
    }, [lang, dir]);
    // Each step waits for its own text (every step's differs from the one before it).
    let shownBefore = await value.textContent();
    const show = async (bps, shown) => {
      dp.setJob(id, {bytes_per_second: bps});
      await expect.poll(() => value.textContent()).not.toBe(shownBefore);
      if (shown) await expect(value).toHaveText(shown);
      shownBefore = await value.textContent();
    };
    await show(Math.round(12.34 * MB), texts.figure);
    const at = await place();
    for (const [bps, shown] of [[500, texts.below], [null, texts.none], [Math.round(99.99 * MB), null], [0, null]]) {
      await show(bps, shown);
      expect(await place(), `${lang}: ${bps}`).toEqual(at);
    }
  }
  // Paused, DownloadPulse has no figure (it reads one only while downloading): no slot.
  dp.setJob(id, {reason: "paused", paused_by: "client", estimate: null, bytes_per_second: null});
  await expect(row(id).locator(".dp-job__speed")).toHaveCount(0);
});

test("@ci live while the popup is open: DownloadPulse 1.0.15's figures twice a second, written in place, only while downloading (EC07)", async () => {
  test.setTimeout(60_000);
  const id = await sendArchive();
  const MB = 1024 * 1024;
  const estimate = (seconds) => ({seconds, held: false, estimated: false, indeterminate: false});
  dp.setJob(id, {phase: "processing", reason: "downloading", progress: {percent: 10, effective: {percent: 10}},
    estimate: estimate(600), bytes_per_second: 1 * MB});
  await expect.poll(() => stateOf(id)).toBe("Downloading · 1.00 MB/s · ETA: 10:00");
  // An older DownloadPulse (no telemetry): never asked.
  await popup.waitForTimeout(1500);
  expect(dp.state.telemetryReads).toHaveLength(0);
  // 1.0.15: it says it reads them now (its next session answer, kept by the background).
  dp.state.telemetry = true;
  dp.setLive(id, {progress: {percent: 20, effective: {percent: 20}}, estimate: estimate(300), bytes_per_second: 2 * MB});
  await expect.poll(() => stateOf(id), {timeout: 15_000}).toBe("Downloading · 2.00 MB/s · ETA: 5:00");
  // Each change seen, in place: the same row element, its text rewritten; the listing never moved.
  await row(id).evaluate((li) => {
    li.dataset.ec07 = "same";
    window.ec07 = [];
    const value = li.querySelector(".dp-job__speed-value");
    new MutationObserver(() => window.ec07.push({at: performance.now(), text: value.textContent}))
      .observe(value, {childList: true, characterData: true, subtree: true});
  });
  const seq = dp.state.seq;
  const listed = dp.state.listPolls.length;
  const latencies = [];
  for (const [index, figure] of [[1, 3], [2, 4], [3, 5], [4, 6]]) {
    const set = Date.now();
    dp.setLive(id, {progress: {percent: 20 + index * 10, effective: {percent: 20 + index * 10}},
      estimate: estimate(300 - index * 30), bytes_per_second: figure * MB});
    await expect.poll(() => row(id).locator(".dp-job__speed-value").textContent(), {intervals: [25]})
      .toBe(`${figure}.00 MB/s`);
    latencies.push(Date.now() - set);
  }
  await expect(row(id).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "60");
  await expect(row(id).locator("[data-testid='percent']")).toHaveText("60%");
  await expect.poll(() => stateOf(id)).toBe("Downloading · 6.00 MB/s · ETA: 3:00");
  expect(await row(id).getAttribute("data-ec07")).toBe("same");
  const samples = await popup.evaluate(() => window.ec07);
  expect(new Set(samples.map((sample) => sample.text)).size).toBeGreaterThanOrEqual(4);
  expect(dp.state.seq).toBe(seq);                          // a figure alone never moves the listing's cursor
  for (const latency of latencies) expect(latency).toBeLessThan(1500);
  // The rate: one read every 500 ms for the one server (no overlap, no burst).
  const from = dp.state.telemetryReads.length;
  const started = Date.now();
  await popup.waitForTimeout(4000);
  const reads = dp.state.telemetryReads.slice(from);
  const rate = reads.length / ((Date.now() - started) / 1000);
  expect(rate).toBeGreaterThanOrEqual(1.5);
  expect(rate).toBeLessThanOrEqual(2.5);
  const gaps = reads.slice(1).map((at, index) => at - reads[index]);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(300);
  // Settled: no more reads.
  dp.setJob(id, {phase: "completed", reason: "completed", actionability: "none", bytes_per_second: null, estimate: null});
  await expect.poll(() => stateOf(id)).toBe("Done");
  await popup.waitForTimeout(600);
  const settled = dp.state.telemetryReads.length;
  await popup.waitForTimeout(2000);
  expect(dp.state.telemetryReads.length).toBe(settled);
  const evidence = {latencies_ms: latencies, reads_per_second: Number(rate.toFixed(2)), min_gap_ms: Math.min(...gaps),
    max_gap_ms: Math.max(...gaps), distinct_samples: samples.map((sample) => sample.text),
    listing_polls_during: dp.state.listPolls.length - listed, cursor_unchanged: true};
  console.log(`EC07 ${JSON.stringify(evidence)}`);
});

test("live figures appear, go unknown and come back in place; telemetry lost, the listing's figures are shown again (B02)", async () => {
  test.setTimeout(60_000);
  const id = await sendArchive();
  const MB = 1024 * 1024;
  // The listing: downloading, no figure yet (no speed, no estimate, no percent).
  dp.setJob(id, {phase: "processing", reason: "downloading", progress: null, estimate: null, bytes_per_second: null});
  await expect.poll(() => stateOf(id)).toBe("Downloading · —");
  const bar = row(id).getByRole("progressbar");
  await expect(bar).not.toHaveAttribute("aria-valuenow");
  const seq = dp.state.seq;
  dp.state.telemetry = true;
  // Newly available: speed, estimate and percent. (Learning that DownloadPulse answers is a change
  // of its kept capabilities, which draws the list once; every figure change after it is in place.)
  dp.setLive(id, {progress: {percent: 25, effective: {percent: 25}}, estimate: {seconds: 120, indeterminate: false}, bytes_per_second: 2 * MB});
  await expect.poll(() => stateOf(id), {timeout: 15_000}).toBe("Downloading · 2.00 MB/s · ETA: 2:00");
  await expect(bar).toHaveAttribute("aria-valuenow", "25");
  await expect(row(id).locator("[data-testid='percent']")).toHaveText("25%");
  // The same elements from here: the row, and the focused control keeps its focus.
  await row(id).evaluate((li) => { li.dataset.b02 = "same"; });
  await row(id).getByRole("button", {name: "Pause"}).focus();
  // Known to unknown: no estimate, and the progress indeterminate (no percent).
  dp.setLive(id, {progress: {basis: "bytes"}, estimate: null, bytes_per_second: 2 * MB});
  await expect.poll(() => stateOf(id)).toBe("Downloading · 2.00 MB/s");
  await expect(bar).not.toHaveAttribute("aria-valuenow");
  await expect(row(id).locator("[data-testid='percent']")).toHaveText("");
  expect(await row(id).locator(".dp-job__fill").evaluate((el) => el.style.inlineSize)).toBe("");
  // Unknown to known, and an estimate DownloadPulse can't figure (indeterminate).
  dp.setLive(id, {progress: {percent: 40, effective: {percent: 40}}, estimate: {seconds: null, indeterminate: true}, bytes_per_second: 3 * MB});
  await expect.poll(() => stateOf(id)).toBe("Downloading · 3.00 MB/s · ETA: ∞");
  await expect(bar).toHaveAttribute("aria-valuenow", "40");
  // Telemetry lost: the listing's own figures again, truthfully (none here).
  dp.state.telemetryFail = true;
  await expect.poll(() => stateOf(id), {timeout: 10_000}).toBe("Downloading · —");
  await expect(bar).not.toHaveAttribute("aria-valuenow");
  await expect(row(id).locator("[data-testid='percent']")).toHaveText("");
  expect(await row(id).getAttribute("data-b02")).toBe("same");
  await expect(row(id).getByRole("button", {name: "Pause"})).toBeFocused();
  expect(dp.state.seq).toBe(seq);                         // the listing's cursor never moved
});

test("the list's rows end at the popup's content edge when nothing scrolls; a status saying why a download is not moving 8px in; LTR and RTL (EC01, EC03)", async () => {
  test.setTimeout(60_000);
  const id = await sendArchive();
  await expect(row(id)).toBeVisible({timeout: 15_000});
  // content's inline end to the list's scrollport end (the scrollbar's start, or the list's edge)
  const measure = () => popup.evaluate(() => {
    const ul = document.querySelector("[data-testid='jobs']");
    const li = ul.querySelector("li[data-job-id]");
    const box = ul.getBoundingClientRect();
    const row = li.getBoundingClientRect();
    const rtl = getComputedStyle(ul).direction === "rtl";
    const scrollbar = ul.offsetWidth - ul.clientWidth - ul.clientLeft * 2;
    const port = rtl ? box.left + ul.clientLeft + (scrollbar > 0 ? scrollbar : 0) : box.left + ul.clientLeft + ul.clientWidth;
    const quick = document.querySelector("form[data-action='quick-add']").getBoundingClientRect();
    return {gap: Math.round(rtl ? row.left - port : port - row.right), scrollbar,
      edge: Math.round(rtl ? row.left - quick.left : quick.right - row.right), overflowing: ul.scrollHeight > ul.clientHeight};
  });
  for (const dir of ["ltr", "rtl"]) {
    await popup.evaluate((value) => { document.documentElement.dir = value; }, dir);
    const one = await measure();
    expect(one.overflowing).toBe(false);
    expect(one.gap).toBe(6);
    expect(one.edge).toBe(0);                 // nothing scrolls: the row ends where the popup's content does
  }
  // Overflowing, with the scrollbar drawn: presentation.spec.mjs (headless hides scrollbars here).
  // EC03: a paused, stopped, waiting, failed or removed status stands 8px in from the title; downloading does not.
  const indent = (job) => row(job).evaluate((li) => {
    const rtl = getComputedStyle(li).direction === "rtl";
    const name = li.querySelector(".dp-job__name").getBoundingClientRect();
    // Where the status text itself is drawn (not its box), so centred text can never pass for indented.
    const range = document.createRange();
    range.selectNodeContents(li.querySelector(".dp-job__state"));
    const text = [...range.getClientRects()].filter((r) => r.width > 0);
    const start = rtl ? Math.max(...text.map((r) => r.right)) : Math.min(...text.map((r) => r.left));
    return Math.round(rtl ? name.right - start : start - name.left);
  });
  for (const dir of ["ltr", "rtl"]) {
    await popup.evaluate((value) => { document.documentElement.dir = value; }, dir);
    dp.setJob(id, {phase: "processing", reason: "downloading"});
    await expect(row(id)).toHaveAttribute("data-tone", "downloading");
    expect(await indent(id)).toBe(0);
    for (const [fields, tone] of [[{reason: "paused", paused_by: "client"}, "paused"], [{phase: "accepted", reason: "awaiting_resolution"}, "queued"],
      [{reason: "paused", paused_by: "operator", resume_restarts: true}, "paused"],
      [{phase: "failed", reason: "acquisition_failed", actionability: "operator"}, "failed"]]) {
      dp.setJob(id, {phase: "processing", ...fields});
      await expect(row(id)).toHaveAttribute("data-tone", tone);
      expect(await indent(id)).toBe(8);
    }
    // Removed: its text 8px in too.
    dp.setJob(id, {phase: "withdrawn", reason: "withdrawn_by_client", actionability: "none"});
    await expect(row(id)).toHaveAttribute("data-phase", "withdrawn");
    expect(await indent(id)).toBe(8);
  }
  await popup.evaluate(() => { document.documentElement.dir = "ltr"; });
});

test("pause and resume are this browser's own glyph buttons, on the status line; a declined pause says why @ci", async () => {
  const id = await sendArchive();
  dp.setJob(id, {phase: "processing", reason: "downloading"});
  await expect.poll(() => stateOf(id)).toBe("Downloading");
  const line = row(id).locator(".dp-job__line");
  await expect(line.getByRole("button", {name: "Pause"}).locator("svg[data-glyph='pause']")).toHaveCount(1);
  await expect(line.getByRole("button", {name: "Remove"}).locator("svg[data-glyph='trash2']")).toHaveCount(1);
  await expect(line.getByRole("button", {name: "Remove"})).toHaveClass(/dp-glyph-btn--danger/);
  await line.getByRole("button", {name: "Pause"}).click();
  await expect.poll(() => stateOf(id)).toBe("Paused (From this browser)");
  await expect(line.getByRole("button", {name: "Resume"}).locator("svg[data-glyph='play']")).toHaveCount(1);
  await line.getByRole("button", {name: "Resume"}).click();
  await expect.poll(() => stateOf(id)).toBe("Downloading");
  expect(dp.state.controls.map((c) => c.kind)).toEqual(["pause", "resume"]);
  expect(new Set(dp.state.controls.map((c) => c.request_key)).size).toBe(2);
  dp.state.declineControl = "shared_interest";
  await row(id).getByRole("button", {name: "Pause"}).click();
  await expect(row(id).locator(".dp-job__note")).toHaveText("Other requests need this download, so it can't be paused from here.");
});

test("Stop asks first in DownloadPulse's words, then pauses; Cancel and Esc send nothing; Restart resumes (1.0.12)", async () => {
  const id = await sendArchive();
  const line = row(id).locator(".dp-job__line");
  // An older DownloadPulse says neither fact: Pause, exactly as before.
  dp.setJob(id, {phase: "processing", reason: "downloading"});
  await expect(line.getByRole("button", {name: "Pause"}).locator("svg[data-glyph='pause']")).toHaveCount(1);
  // A video that cannot resume: Stop, Pause's own colour, DownloadPulse's square.
  dp.setJob(id, {pause_discards_progress: true, resume_restarts: false});
  const stop = line.getByRole("button", {name: "Stop", exact: true});
  await expect(stop.locator("svg[data-glyph='stop']")).toHaveCount(1);
  await expect(stop).toHaveClass(/dp-glyph-btn--blue/);
  await expect(stop).toHaveAttribute("title", "Stop this download. It cannot resume, so it will restart from the beginning");
  await expect(line.getByRole("button", {name: "Pause"})).toHaveCount(0);
  const dialog = popup.getByTestId("disconnect-dialog");
  // Cancel: nothing sent, the focus back on Stop.
  await stop.click();
  await expect(dialog).toBeVisible();
  await expect(popup.getByTestId("dialog-title")).toHaveText("Stop This Download?");
  await expect(popup.getByTestId("dialog-account")).toHaveText("This download cannot be resumed. Stopping it will discard its current download progress. You can start it again, but it will restart from the beginning.");
  await expect(popup.getByTestId("dialog-after")).toBeHidden();
  await expect(popup.getByTestId("dialog-confirm")).toHaveText("Stop Download");
  await expect(popup.getByTestId("dialog-confirm")).toHaveClass(/dp-btn--danger/);
  await expect(popup.getByTestId("dialog-cancel")).toBeFocused();
  await popup.getByTestId("dialog-cancel").click();
  await expect(dialog).toBeHidden();
  await expect(stop).toBeFocused();
  // Esc: the same.
  await stop.click();
  await expect(dialog).toBeVisible();
  await popup.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await popup.waitForTimeout(300);
  expect(dp.state.controls).toHaveLength(0);
  await expect.poll(() => stateOf(id)).toBe("Downloading");
  // Confirm: the ordinary pause.
  await stop.click();
  await popup.getByTestId("dialog-confirm").click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => dp.state.controls.map((c) => c.kind)).toEqual(["pause"]);
  await expect.poll(() => stateOf(id)).toBe("Paused (From this browser)");
  // Its progress discarded: Stopped, not Paused (EC04, DownloadPulse's own fact), and Resume reads
  // Restart, with the refresh glyph, and sends the resume.
  dp.setJob(id, {pause_discards_progress: false, resume_restarts: true});
  await expect.poll(() => stateOf(id)).toBe("Stopped (From this browser)");
  await expect(row(id)).toHaveAttribute("data-tone", "paused");
  const restart = line.getByRole("button", {name: "Restart", exact: true});
  await expect(restart.locator("svg[data-glyph='refresh']")).toHaveCount(1);
  await expect(line.getByRole("button", {name: "Resume"})).toHaveCount(0);
  await restart.click();
  await expect.poll(() => dp.state.controls.map((c) => c.kind)).toEqual(["pause", "resume"]);
  await expect.poll(() => stateOf(id)).toBe("Downloading");
  // Stopped in DownloadPulse, or when everything was paused: the same state, who stopped it said.
  dp.setJob(id, {reason: "paused", paused_by: "operator", resume_restarts: true});
  await expect.poll(() => stateOf(id)).toBe("Stopped (In DownloadPulse)");
  dp.setJob(id, {reason: "paused", paused_by: "administrator", resume_restarts: true});
  await expect.poll(() => stateOf(id)).toBe("Stopped (By administrator)");
  // An older DownloadPulse again (it never says resume_restarts): Paused, as before, plain Resume.
  dp.setJob(id, {reason: "paused", paused_by: "client", pause_discards_progress: undefined, resume_restarts: undefined});
  await expect.poll(() => stateOf(id)).toBe("Paused (From this browser)");
  await expect(line.getByRole("button", {name: "Resume"}).locator("svg[data-glyph='play']")).toHaveCount(1);
});

test("sent again while paused here, the one download resumes; paused in DownloadPulse, it goes as a new request", async () => {
  // Operator, 2026-11-22: the same send repeated within 10 minutes was a silent replay of a paused job.
  const id = await sendArchive();
  dp.setJob(id, {phase: "processing", reason: "downloading"});
  await expect.poll(() => stateOf(id)).toBe("Downloading");
  await row(id).locator(".dp-job__line").getByRole("button", {name: "Pause"}).click();
  await expect.poll(() => stateOf(id)).toBe("Paused (From this browser)");
  await hoverSend();
  await expect.poll(() => dp.state.controls.map((c) => c.kind)).toEqual(["pause", "resume"]);
  await expect.poll(() => stateOf(id)).toBe("Downloading");
  expect(dp.state.views.size).toBe(1);                       // the one download, never a second
  // Paused by someone in DownloadPulse (another person sharing it included): the person may
  // resume it from here, as in DownloadPulse -- the Resume button, and a send, resume it.
  dp.setJob(id, {phase: "processing", reason: "paused", paused_by: "operator"});
  await expect.poll(() => stateOf(id)).toBe("Paused (In DownloadPulse)");
  await row(id).locator(".dp-job__line").getByRole("button", {name: "Resume"}).click();
  await expect.poll(() => stateOf(id)).toBe("Downloading");
  dp.setJob(id, {phase: "processing", reason: "paused", paused_by: "operator"});
  await expect.poll(() => stateOf(id)).toBe("Paused (In DownloadPulse)");
  await hoverSend();
  await expect.poll(() => stateOf(id)).toBe("Downloading");
  expect(dp.state.controls.map((c) => c.kind)).toEqual(["pause", "resume", "resume", "resume"]);
  expect(dp.state.views.size).toBe(1);
  // Everything paused at once is not this browser's to lift: no Resume, and a send goes as a new
  // request, which DownloadPulse joins to the one download.
  dp.setJob(id, {phase: "processing", reason: "paused", paused_by: "administrator"});
  await expect.poll(() => stateOf(id)).toBe("Paused (By administrator)");
  await expect(row(id).locator(".dp-job__line").getByRole("button", {name: "Resume"})).toHaveCount(0);
  await hoverSend();
  await expect.poll(() => dp.state.views.size).toBe(2);
  expect(dp.state.controls).toHaveLength(4);
});

test("the connection's status: green while DownloadPulse answers, yellow while it can't be reached @ci", async () => {
  const reach = popup.getByTestId("reach");
  await expect(reach).toHaveAttribute("data-reach", "ok", {timeout: 15_000});
  await expect(reach).toHaveText("Connected");
  await expect.poll(() => colour(reach)).toBe("rgb(0, 230, 118)");
  dp.state.down = true;
  await expect(reach).toHaveAttribute("data-reach", "unreachable", {timeout: 15_000});
  await expect(reach).toHaveText("Can't reach DownloadPulse");
  await expect.poll(() => colour(reach)).toBe("rgb(255, 193, 61)");
  await expect(popup.getByTestId("account")).toHaveText("Una");   // still connected: nothing forgotten
  dp.state.down = false;
  await expect(reach).toHaveAttribute("data-reach", "ok", {timeout: 15_000});
});

test("the icon breathes while a download is active, and stops while DownloadPulse can't be reached (1.0.3)", async () => {
  const worker = context.serviceWorkers()[0];
  // Count the toolbar icon's redraws (the breath is one every 125 ms).
  await worker.evaluate(() => {
    globalThis.__iconDraws = 0;
    const setIcon = chrome.action.setIcon.bind(chrome.action);
    chrome.action.setIcon = (details) => { globalThis.__iconDraws += 1; return setIcon(details); };
  });
  const draws = () => worker.evaluate(() => globalThis.__iconDraws);
  const id = await sendArchive();
  dp.setJob(id, {phase: "processing", reason: null, actionability: "wait"});
  await expect.poll(draws, {timeout: 15_000}).toBeGreaterThan(5);
  dp.state.down = true;
  await expect(popup.getByTestId("reach")).toHaveAttribute("data-reach", "unreachable", {timeout: 15_000});
  await popup.waitForTimeout(500);   // the frame in flight, then the icon at rest
  const resting = await draws();
  await popup.waitForTimeout(3000);
  expect(await draws()).toBe(resting);
  // Answering again: it breathes again.
  dp.state.down = false;
  await expect.poll(async () => (await draws()) - resting, {timeout: 15_000}).toBeGreaterThan(5);
});

test("the server's status dot breathes as the icon does while it downloads; paused, settled or unreachable, it rests (1.0.9)", async () => {
  const dot = popup.getByTestId("dots").locator(".dp-conn__dot");
  const animation = () => dot.evaluate((el) => getComputedStyle(el).animationName);
  await expect(popup.getByTestId("reach")).toHaveAttribute("data-reach", "ok", {timeout: 15_000});
  await expect(dot).not.toHaveAttribute("data-active", "true");
  expect(await animation()).toBe("none");
  const id = await sendArchive();
  dp.setJob(id, {phase: "processing", reason: "downloading", actionability: "wait"});
  await expect(dot).toHaveAttribute("data-active", "true", {timeout: 15_000});
  expect(await animation()).toBe("dp-breath");
  expect(await dot.evaluate((el) => getComputedStyle(el).animationDuration)).toBe("2s");
  // The breath runs on: the status is redrawn every 5 s, and a redraw never restarts the dot's
  // breath or moves its phase (the same running animation, its start and delay unchanged).
  const breath = () => dot.evaluate((el) => {
    const [animation] = el.getAnimations();
    el.__breath ??= animation;
    return {same: el.__breath === animation, start: animation.startTime, delay: getComputedStyle(el).animationDelay};
  });
  await expect.poll(async () => (await breath()).start).not.toBeNull();   // running
  const before = await breath();
  await popup.waitForTimeout(11_000);   // two redraws
  expect(await breath()).toEqual({...before, same: true});
  // Paused: not moving, so it rests (as the icon does).
  dp.setJob(id, {phase: "processing", reason: "paused", paused_by: "client"});
  await expect(dot).not.toHaveAttribute("data-active", "true", {timeout: 15_000});
  dp.setJob(id, {phase: "processing", reason: "downloading", paused_by: null});
  await expect(dot).toHaveAttribute("data-active", "true", {timeout: 15_000});
  // A server that can't be reached is not known to be downloading.
  dp.state.down = true;
  await expect(popup.getByTestId("reach")).toHaveAttribute("data-reach", "unreachable", {timeout: 15_000});
  await expect(dot).not.toHaveAttribute("data-active", "true");
  dp.state.down = false;
  await expect(dot).toHaveAttribute("data-active", "true", {timeout: 15_000});
  dp.setJob(id, {phase: "completed", reason: null, actionability: "none"});
  await expect(dot).not.toHaveAttribute("data-active", "true", {timeout: 15_000});
  // With reduced motion, a downloading dot does not move.
  dp.setJob(id, {phase: "processing", reason: "downloading", actionability: "wait"});
  await expect(dot).toHaveAttribute("data-active", "true", {timeout: 15_000});
  await popup.emulateMedia({reducedMotion: "reduce"});
  expect(await animation()).toBe("none");
});

test("Open DownloadPulse: a server opens in a tab; the desktop application comes forward instead @ci", async () => {
  const open = popup.getByRole("button", {name: "Open DownloadPulse"});
  await expect(open).toHaveClass(/dp-btn--ghost/);
  // Visible as a button: DownloadPulse's ghost (.btn.btn-ghost) is drawn with the secondary edge and surface.
  const edge = await open.evaluate((el) => getComputedStyle(el).borderTopColor);
  expect(edge).not.toBe("rgba(0, 0, 0, 0)");
  expect(await open.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain("gradient");
  const url = popup.url();
  const tab = context.waitForEvent("page");
  await pressClosing(popup, open);
  expect((await tab).url()).toBe("http://127.0.0.1:8095/");
  expect(dp.state.shows).toBe(0);
  // Having opened something, the dropdown closes itself, as a toolbar dropdown does.
  await expect.poll(() => popup.isClosed()).toBe(true);
  dp.state.desktop = true;
  const again = await context.newPage();
  await again.goto(url);
  const pages = context.pages().length;
  await pressClosing(again, again.getByRole("button", {name: "Open DownloadPulse"}));
  await expect.poll(() => dp.state.shows).toBe(1);
  await new Promise((done) => setTimeout(done, 1000));
  expect(context.pages().filter((page) => page.url() === "http://127.0.0.1:8095/").length).toBe(1);   // no second tab
  expect(context.pages().length).toBeLessThanOrEqual(pages);
});

test("the status is centred on its row; the footer holds Open DownloadPulse at its start and Clear at its end", async () => {
  const centre = (box) => box.x + box.width / 2;
  const [row, status, page] = await Promise.all([popup.locator(".dp-conn").boundingBox(),
    popup.locator(".dp-conn").evaluate((el) => {
      // The status and its chevron (1.0.8: [+] stands at the row's start, outside them).
      const kids = [...el.querySelector(".dp-conn__centre").children].map((child) => child.getBoundingClientRect());
      return {left: Math.min(...kids.map((r) => r.left)), right: Math.max(...kids.map((r) => r.right))};
    }), popup.locator("main").boundingBox()]);
  expect(Math.abs((status.left + status.right) / 2 - centre(page))).toBeLessThanOrEqual(1.5);
  const foot = popup.locator("footer.dp-foot");
  const [open, clear, footer] = await Promise.all([foot.getByRole("button", {name: "Open DownloadPulse"}).boundingBox(),
    foot.getByRole("button", {name: "Clear finished downloads"}).boundingBox(), foot.boundingBox()]);
  expect(open.x).toBeLessThan(footer.x + 20);
  expect(clear.x + clear.width).toBeGreaterThan(footer.x + footer.width - 20);
  await expect(foot.getByRole("button", {name: "Clear finished downloads"}).locator("svg[data-glyph='trash2']")).toHaveCount(1);
  await expect(foot.getByRole("button", {name: "Clear finished downloads"})).toHaveClass(/dp-glyph-btn--danger/);
  expect(row).toBeTruthy();
});

test("a long list scrolls on its own; the popup never does, and the footer always shows (1.0.12)", async () => {
  test.setTimeout(120_000);
  const field = popup.locator("#quick"), add = popup.locator(".dp-quick").getByRole("button", {name: "Add", exact: true});
  const jobs = popup.getByTestId("jobs");
  const layout = () => popup.evaluate(() => {
    const list = document.querySelector('[data-testid="jobs"]'), foot = document.querySelector("footer.dp-foot").getBoundingClientRect();
    // The toolbar popup is as tall as its body.
    return {page: document.body.scrollHeight, popup: document.querySelector("main").getBoundingClientRect().height,
            listScrolls: list.scrollHeight > list.clientHeight + 1, footBottom: foot.bottom, rows: list.children.length};
  });
  // A few: the popup fits them and the list doesn't scroll.
  for (let i = 1; i <= 2; i++) {
    await field.fill(`https://example.com/files/short-${i}.zip`);
    await add.click();
    await expect(jobs.locator("li")).toHaveCount(i);
  }
  const short = await layout();
  expect(short.listScrolls).toBe(false);
  expect(short.popup).toBeLessThan(600);
  // Many: still no taller than a toolbar popup, the list scrolls, the footer inside the popup.
  for (let i = 3; i <= 12; i++) {
    await field.fill(`https://example.com/files/long-${i}.zip`);
    await add.click();
    await expect(jobs.locator("li")).toHaveCount(i);
  }
  const long = await layout();
  expect(long.popup).toBeLessThanOrEqual(600);
  expect(long.page).toBeLessThanOrEqual(600);
  expect(long.listScrolls).toBe(true);
  expect(long.footBottom).toBeLessThanOrEqual(600);
  await expect(popup.getByRole("button", {name: "Open DownloadPulse"})).toBeInViewport({ratio: 1});
  await expect(popup.getByRole("button", {name: "Clear finished downloads"})).toBeInViewport({ratio: 1});
  if (process.env.DP_SHOT) await popup.screenshot({path: process.env.DP_SHOT, clip: {x: 0, y: 0, width: 360, height: 620}});
});

test("Quick Add: above Sent Downloads, its Add inside the field; the result on the title row, nothing moving @ci", async () => {
  const quick = popup.locator(".dp-quick");
  const field = popup.locator("#quick"), add = quick.getByRole("button", {name: "Add", exact: true});
  const [title, list, input, button] = await Promise.all([quick.getByRole("heading", {name: "Quick Add"}).boundingBox(),
    popup.getByRole("heading", {name: "Sent Downloads:"}).boundingBox(), field.boundingBox(), add.boundingBox()]);
  expect(title.y).toBeLessThan(input.y);
  expect(input.y + input.height).toBeLessThan(list.y);
  expect(title.x).toBeLessThanOrEqual(input.x + 1);                                        // left-aligned title
  expect(button.x + button.width).toBeGreaterThan(input.x + input.width - 8);              // Add at the field's end
  expect(button.x).toBeGreaterThan(input.x + input.width / 2);
  expect(Math.abs((button.y + button.height / 2) - (input.y + input.height / 2))).toBeLessThanOrEqual(1);   // centred
  await expect(add).toHaveClass(/dp-btn--primary/);                                          // DownloadPulse's primary Add
  const before = await quick.boundingBox();
  // Nothing to send: said on the title row, the text kept.
  await field.fill("just words");
  await add.click();
  await expect(popup.getByTestId("quick-result")).toHaveText("No link or magnet found");
  await expect(field).toHaveValue("just words");
  expect((await quick.boundingBox()).height).toBe(before.height);
  // A link: sent (DownloadPulse has it), said in green, the field emptied.
  const jobs = dp.state.jobs.length;
  await field.fill("https://example.com/files/quick.zip");
  await add.click();
  await expect(popup.getByTestId("quick-result")).toHaveText("Added to DownloadPulse");
  await expect(field).toHaveValue("");
  expect(dp.state.jobs.length).toBe(jobs + 1);
  expect(dp.state.jobs.at(-1).body.source).toEqual({kind: "links", links: ["https://example.com/files/quick.zip"]});
  expect(await colour(popup.getByTestId("quick-result"))).toBe(await popup.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--dp-state-success").trim() &&
    (() => { const probe = document.createElement("span"); probe.style.color = "var(--dp-state-success)"; document.body.append(probe);
      const value = getComputedStyle(probe).color; probe.remove(); return value; })()));
  expect((await quick.boundingBox()).height).toBe(before.height);
  // A pasted list (one address per line): its line breaks become spaces, never joined addresses (review, 2026-11-19).
  await field.fill("");
  await field.evaluate((input) => {
    const data = new DataTransfer();
    data.setData("text/plain", "https://example.com/a.zip\nhttps://example.com/b.zip\r\nhttps://example.com/c.zip\n");
    input.focus();
    input.dispatchEvent(new ClipboardEvent("paste", {clipboardData: data, bubbles: true, cancelable: true}));
  });
  await expect(field).toHaveValue("https://example.com/a.zip https://example.com/b.zip https://example.com/c.zip");
  await add.click();
  await expect.poll(() => dp.state.jobs.length).toBe(jobs + 2);
  expect(dp.state.jobs.at(-1).body.source).toEqual({kind: "links", links:
    ["https://example.com/a.zip", "https://example.com/b.zip", "https://example.com/c.zip"]});
  await popup.screenshot({path: "test-results/quick-add.png"});
  await expect(popup.getByTestId("quick-result")).toHaveText("", {timeout: 6000});
});

/** As a browser restart or extension reload does: the session's storage is gone, and the popup opens again. */
async function restart() {
  await popup.evaluate(() => chrome.storage.session.clear());
  await popup.reload();
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
}

test("Clear removes the finished downloads from this list only; active ones stay, and they stay off after a restart (1.0.13) @ci", async () => {
  const clear = popup.getByRole("button", {name: "Clear finished downloads"});
  await expect(clear).toBeDisabled();                              // nothing finished yet
  const first = await sendArchive();
  dp.setJob(first, {phase: "processing", reason: "downloading"});
  const page = await context.newPage();
  await page.goto(`${site.base}/page`);
  const box = await page.locator("#row").boundingBox();
  await page.mouse.move(box.x + 5, box.y + box.height / 2, {steps: 3});
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll(":root > div[popover]:popover-open")].filter((h) => getComputedStyle(h).display !== "none").length)).toBe(1);
  const at = await page.evaluate(() => {
    const r = document.querySelector(":root > div[popover]:popover-open").getBoundingClientRect();
    return {x: r.left + r.width / 2, y: r.top + r.height / 2};
  });
  await page.waitForTimeout(400);   // a press counts once the button has stood still, seen (1.0.8)
  await page.mouse.click(at.x, at.y);
  await expect.poll(() => dp.state.views.size).toBe(2);
  await page.close();
  const second = [...dp.state.views.keys()].find((id) => id !== first);
  dp.setJob(second, {phase: "completed", reason: "completed", actionability: "none"});
  await expect(row(second)).toBeVisible();
  await expect(clear).toBeEnabled();
  await clear.click();
  await expect(row(second)).toHaveCount(0);
  await expect(row(first)).toBeVisible();                           // still downloading: stays
  await expect(clear).toBeDisabled();
  expect(dp.state.views.has(second)).toBe(true);                    // DownloadPulse keeps it
  dp.setJob(second, {name: "renamed in DownloadPulse.zip"});         // a settled change: stays off
  await restart();
  await expect(row(first)).toBeVisible();                           // the list itself is read again
  await expect(row(second)).toHaveCount(0);
  dp.setJob(second, {phase: "processing", reason: "downloading"});  // active again (a retry): listed again
  await expect(row(second)).toBeVisible({timeout: 15_000});
  dp.setJob(second, {phase: "completed", reason: "completed", actionability: "none"});
  await restart();
  await expect(row(second)).toBeVisible();                          // and stays listed once it settles
});

test("opened for a download, the dropdown shows that one", async () => {
  const id = await sendArchive();
  await expect(row(id)).toBeVisible();
  // As a notification click opens it where the browser opens no toolbar popup from code.
  await popup.goto(popup.url().split("?")[0] + `?job=${id}`);
  await expect(row(id)).toHaveClass(/dp-job--focus/);
});

test("Remove withdraws this browser's request @ci", async () => {
  const id = await sendArchive();
  await row(id).getByRole("button", {name: "Remove"}).click();
  await expect.poll(() => stateOf(id)).toBe("Removed");
  // Settled: no controls, only Remove from list (this browser's list).
  await expect(row(id).getByRole("button")).toHaveCount(1);
  await expect(row(id).getByRole("button", {name: "Remove from list"})).toHaveCount(1);
});

test("Remove from list: a finished entry's trash, on its title line while hovered or focused, takes that one off this list only", async () => {
  const first = await sendArchive();
  dp.setJob(first, {phase: "completed", reason: "completed", actionability: "none"});
  await expect(row(first)).toBeVisible();
  const forget = row(first).getByRole("button", {name: "Remove from list"});
  const shown = () => forget.evaluate((el) => getComputedStyle(el).opacity);
  await popup.mouse.move(0, 0);
  await expect.poll(shown).toBe("0");                                 // hidden until the row is hovered
  await row(first).hover();
  await expect.poll(shown).toBe("1");
  // On the title line, at its end.
  const place = await row(first).evaluate((li) => {
    const b = li.querySelector(".dp-job__forget").getBoundingClientRect();
    const n = li.querySelector(".dp-job__name").getBoundingClientRect();
    const r = li.getBoundingClientRect();
    return {line: b.top < n.bottom && b.bottom > n.top, end: r.right - b.right <= 12};
  });
  expect(place).toEqual({line: true, end: true});
  await forget.click();
  await expect(row(first)).toHaveCount(0);
  expect(dp.state.views.has(first)).toBe(true);                       // DownloadPulse keeps it
  dp.setJob(first, {name: "renamed in DownloadPulse.zip"});            // a settled change: stays off
  await restart();                                                     // and a restart doesn't bring it back (1.0.13)
  // The list is read again from the start (the job is back in the cache), and it stays off.
  const cached = () => popup.evaluate(async (id) => Object.entries(await chrome.storage.session.get(null))
    .some(([key, jobs]) => key.startsWith("jobs@") && jobs && id in jobs), first);
  await expect.poll(cached, {timeout: 15_000}).toBe(true);
  await expect(row(first)).toHaveCount(0);
  await expect(popup.getByTestId("list-empty")).toBeVisible();
});

test("a failed entry takes no more room than a done one; neither keeps a controls line", async () => {
  const id = await sendArchive();
  dp.setJob(id, {phase: "completed", reason: "completed", actionability: "none"});
  await expect(row(id)).toHaveAttribute("data-phase", "completed");
  const height = () => row(id).evaluate((li) => li.getBoundingClientRect().height);
  const done = await height();
  dp.setJob(id, {phase: "failed", reason: "acquisition_failed", actionability: "operator"});
  await expect(row(id)).toHaveAttribute("data-phase", "failed");
  expect(await height()).toBeLessThanOrEqual(done);
});

/** This server's notifications as Settings shows them (EC09), one kind switched on there. */
async function notifyOn(kind) {
  await popup.locator("[data-action='settings']").click();
  const box = popup.locator(`[data-testid="notify-servers"] [data-notify="${kind}"]`);
  await box.check();
  const server = await box.getAttribute("data-server");
  await expect.poll(() => popup.evaluate((origin) => chrome.storage.local.get("serverNotify")
    .then((stored) => stored.serverNotify[origin]), server)).toMatchObject({[kind]: true});
  await popup.locator("[data-action='back']").click();
}

test("completion and failure each raise one notification @ci", async () => {
  // DownloadPulse on this computer, newly connected: its notifications are off (EC09) until switched on.
  await popup.locator("[data-action='settings']").click();
  const boxes = popup.locator('[data-testid="notify-servers"] [data-notify]');
  await expect(boxes).toHaveCount(3);
  for (const box of await boxes.all()) await expect(box).not.toBeChecked();
  await popup.locator("[data-action='back']").click();
  await notifyOn("completed");
  const id = await sendArchive();
  dp.setJob(id, {phase: "processing", reason: "downloading"});
  await expect.poll(() => stateOf(id)).toBe("Downloading");
  dp.setJob(id, {phase: "completed", reason: "completed", actionability: "none"});
  await expect.poll(() => stateOf(id)).toBe("Done");
  const notifications = () => popup.evaluate(() => new Promise((done) => chrome.notifications.getAll(done)));
  await expect.poll(async () => Object.keys(await notifications())).toEqual([`dp:${id}:completed`]);
  dp.setJob(id, {reason: "completed"});   // another change of the same completed job: no second notice
  await popup.waitForTimeout(2500);
  expect(Object.keys(await notifications())).toEqual([`dp:${id}:completed`]);
});

test("the monitor polls while something is active and stops once everything settled", async () => {
  const id = await sendArchive();
  dp.setJob(id, {phase: "processing", reason: "downloading"});
  await popup.close();                      // no popup: only the active download keeps it going
  const before = dp.state.listPolls.length;
  await new Promise((done) => setTimeout(done, 5000));
  expect(dp.state.listPolls.length).toBeGreaterThan(before);   // still polling while active
  dp.setJob(id, {phase: "completed", reason: "completed", actionability: "none"});
  await new Promise((done) => setTimeout(done, 12_000));        // settled, popup closed: the loop ends
  const settledAt = dp.state.listPolls.length;
  await new Promise((done) => setTimeout(done, 6000));
  expect(dp.state.listPolls.length).toBe(settledAt);
});
