// SPDX-License-Identifier: GPL-2.0-or-later
// Tyler second pass, WS3: what sending links means, asked once before anything is sent
// (background/intent.ts, confirm/intent.html): Single video / Entire playlist for a link that opens
// a video in its playlist, then Grouped transfer / Individual transfers; one final Add Downloads.
// Only a DownloadPulse that says it asks (capabilities.submission_intent) is asked about. Driven
// from Quick Add (the popup, here in a tab of its own so it stays open beside the window).
import {test, expect, chromium} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import {readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";
import {pressClosing} from "./press.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");
const SHOTS = process.env.DP_SHOTS || "test-results/ws3";
const VIDEO = "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLbpi6ZahtOH6Ar_3GPy3workQZiTQKzxs";
const PLAYLIST = "https://www.youtube.com/playlist?list=PLbpi6ZahtOH6Ar_3GPy3workQZiTQKzxs";
const A = "https://example.com/files/a.zip", B = "https://example.com/files/b.zip";

test.beforeAll(requireLocalPortFree);

let dp, context, profile, popup;

async function launch(args = [], {realWindow = false} = {}) {
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  dp.state.submissionIntent = true;
  profile = await mkdtemp(join(tmpdir(), "dp-ext-intent-"));
  context = await chromium.launchPersistentContext(profile, {
    // A real window (B2-2) where what is measured is the window as drawn, not an emulated viewport.
    channel: "chromium", headless: true, viewport: realWindow ? null : {width: 1000, height: 800},
    args: [...LOCAL_ARGS, ...args, `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup/popup.html`);
}

async function connect(names = {connect: "Connect to DownloadPulse", agree: "Agree and continue", go: "Connect", later: "Not now"}) {
  await popup.getByRole("button", {name: names.connect, exact: true}).click();
  await popup.getByRole("button", {name: names.agree}).click();
  await popup.getByRole("button", {name: names.go, exact: true}).click();
  await expect(popup.getByTestId("code")).toBeVisible();
  dp.answer("approved");
  await popup.getByRole("button", {name: names.later}).click({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
}

test.afterEach(async () => {
  await context.close();
  await rm(profile, {recursive: true, force: true});
  await dp.close();
});

/** Quick Add ``text``; the window it opens (or none). */
async function quickAdd(text, {asks = true} = {}) {
  await popup.locator("#quick").fill(text);
  const opened = asks ? context.waitForEvent("page", {predicate: (page) => page.url().includes("/confirm/intent.html")}) : null;
  await popup.locator(".dp-quick").getByRole("button", {name: "Add", exact: true}).click();
  if (!opened) return null;
  const window = await opened;
  await window.waitForLoadState();
  await expect(window.getByRole("button", {name: "Add Downloads"})).toBeVisible();
  return window;
}

const radio = (window, name) => window.getByRole("radio", {name: new RegExp(`^${name}`)});

/** Each choice: the radio vertically centred on its title-and-hint block, title and hint on one start edge. */
async function geometry(window) {
  return window.evaluate(() => [...document.querySelectorAll(".dp-intent__choice")].filter((unit) => unit.offsetParent)
    .map((unit) => {
      const r = unit.querySelector("input").getBoundingClientRect();
      const text = unit.querySelector(".dp-intent__text").getBoundingClientRect();
      const title = unit.querySelector(".dp-intent__title").getBoundingClientRect();
      const hint = unit.querySelector(".dp-intent__hint").getBoundingClientRect();
      const rtl = getComputedStyle(unit).direction === "rtl";
      return {centre: Math.abs((r.top + r.height / 2) - (text.top + text.height / 2)),
        edge: rtl ? Math.abs(title.right - hint.right) : Math.abs(title.left - hint.left),
        radioX: rtl ? r.right : r.left, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth};
    }));
}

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

/** Every running animation finished (a disclosure's fade), so a picture shows the settled state. */
async function settled(page) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => null))));
}

test("several links: one window, Grouped transfer by default; Individual transfers send one job each", async () => {
  await launch();
  await connect();
  const window = await quickAdd(`${A} ${B}`);
  await expect(window.getByRole("heading", {name: "Choose How to Add"})).toBeVisible();
  await expect(window.getByText("Items: 2")).toBeVisible();
  await expect(radio(window, "Grouped transfer")).toBeChecked();
  await expect(window.getByText("Create a separate transfer for each item.")).toBeVisible();
  const units = await geometry(window);
  expect(units).toHaveLength(2);
  for (const unit of units) {
    expect(unit.centre).toBeLessThanOrEqual(1);
    expect(unit.edge).toBeLessThanOrEqual(0.5);
    expect(unit.overflow).toBeLessThanOrEqual(0);
  }
  expect(Math.abs(units[0].radioX - units[1].radioX)).toBeLessThanOrEqual(0.5);          // selectors aligned
  await settled(window); await window.screenshot({path: `${SHOTS}/ext-grouping-default.png`});
  // The whole unit is the choice: its hint line chooses it.
  await window.getByText("Create a separate transfer for each item.").click();
  await expect(radio(window, "Individual transfers")).toBeChecked();
  await pressClosing(window, window.getByRole("button", {name: "Add Downloads"}));
  await expect.poll(() => dp.state.jobs.length).toBe(2);
  expect(dp.state.jobs.map((job) => job.body.source)).toEqual([{kind: "links", links: [A]}, {kind: "links", links: [B]}]);
  expect(new Set(dp.state.jobs.map((job) => job.body.idempotency_key)).size).toBe(2);
  // Grouped (the default): one job with both, as before.
  const again = await quickAdd(`https://example.com/files/c.zip https://example.com/files/d.zip`);
  await pressClosing(again, again.getByRole("button", {name: "Add Downloads"}));
  await expect.poll(() => dp.state.jobs.length).toBe(3);
  expect(dp.state.jobs.at(-1).body.source.links).toHaveLength(2);
  expect(dp.state.jobs.at(-1).body.acquisition_scopes).toBeUndefined();
});

test("drawn as DP's own modal: the server's theme, a blank row after the count and between the choices, Cancel at the start, sized to its content", async () => {
  await launch([], {realWindow: true});
  dp.state.appearance = {mode: "light", dark_palette: "dracula", light_palette: "gruvbox-light"};
  await connect();
  const window = await quickAdd(`${A} ${B}`);
  await settled(window);
  await expect.poll(async () => (await modalShape(window)).windowType).toBe("popup");
  // Sized to what it shows: as wide as the modal (400px and the frame), as tall as its content and the frame.
  await expect.poll(async () => {
    const shape = await modalShape(window);
    return shape.windowWidth >= 400 && shape.windowWidth <= 440
      && shape.windowHeight >= shape.contentHeight && shape.windowHeight <= shape.contentHeight + 120 && shape.noScroll;
  }, {timeout: 5_000}).toBe(true);
  const shape = await modalShape(window);
  expect({palette: shape.palette, mode: shape.mode, background: shape.background})
    .toEqual({palette: "gruvbox-light", mode: "light", background: "rgb(242, 229, 188)"});
  expect([shape.headerRule, shape.footerRule]).toEqual(["1px", "1px"]);
  expect([shape.oneRow, shape.cancelAtStart, shape.primaryAtEnd, shape.unstretched]).toEqual([true, true, true, true]);
  // A blank row (18px) after "Items: 2", and between the two choices.
  const rows = await window.evaluate(() => {
    const members = document.querySelector('[data-testid="members"]').getBoundingClientRect();
    const [one, two] = [...document.querySelectorAll('[data-testid="grouping-choices"] .dp-intent__choice')].map((u) => u.getBoundingClientRect());
    return [Math.round(one.top - members.bottom), Math.round(two.top - one.bottom)];
  });
  expect(rows).toEqual([18, 18]);
  for (const dir of ["ltr", "rtl"]) {
    await window.evaluate((value) => { document.documentElement.dir = value; }, dir);
    const mirrored = await modalShape(window);
    expect([dir, mirrored.oneRow, mirrored.cancelAtStart, mirrored.primaryAtEnd]).toEqual([dir, true, true, true]);
    await window.screenshot({path: `${SHOTS}/ext-modal-intent-${dir}.png`});
  }
  await pressClosing(window, window.getByRole("button", {name: "Cancel"}));
  expect(dp.state.jobs).toHaveLength(0);
});

test("a video in its playlist: Single video by default; Entire playlist reveals the grouping in place", async () => {
  await launch();
  await connect();
  const window = await quickAdd(VIDEO);
  await expect(window.getByText("This link opens a video that is part of a playlist.")).toBeVisible();
  await expect(window.getByText(VIDEO)).toBeVisible();
  await expect(radio(window, "Single video")).toBeChecked();
  await expect(window.getByTestId("grouping")).toBeHidden();
  // The link stands apart (operator, 2026-12-12): 26px from the line above it and from the choices below.
  expect(await window.locator('[data-testid="scope"]').evaluate((section) => {
    const [line, link, choices] = [section.querySelector("p"), section.querySelector(".dp-intent__link"),
      section.querySelector(".dp-intent__choices")].map((el) => el.getBoundingClientRect());
    return [Math.round(link.top - line.bottom), Math.round(choices.top - link.bottom)];
  })).toEqual([26, 26]);
  await settled(window); await window.screenshot({path: `${SHOTS}/ext-scope-default.png`});
  await radio(window, "Entire playlist").check();
  await expect(window.getByTestId("grouping")).toBeVisible();
  await expect(window.getByText("Choose how to download the playlist's videos.")).toBeVisible();
  await expect(window.getByText("Create a separate transfer for each video.")).toBeVisible();     // video-only wording
  await expect(radio(window, "Grouped transfer")).toBeChecked();
  for (const unit of await geometry(window)) expect(unit.centre).toBeLessThanOrEqual(1);
  await settled(window); await window.screenshot({path: `${SHOTS}/ext-scope-playlist-grouping.png`});
  await pressClosing(window, window.getByRole("button", {name: "Add Downloads"}));
  await expect.poll(() => dp.state.jobs.length).toBe(1);
  expect(dp.state.jobs[0].body.source).toEqual({kind: "links", links: [VIDEO]});
  expect(dp.state.jobs[0].body.acquisition_scopes).toEqual({[VIDEO]: "collection"});
  // Single video: the scope is sent, the grouping was never asked.
  const single = await quickAdd(VIDEO);
  await pressClosing(single, single.getByRole("button", {name: "Add Downloads"}));
  await expect.poll(() => dp.state.jobs.length).toBe(2);
  expect(dp.state.jobs[1].body.acquisition_scopes).toEqual({[VIDEO]: "item"});
});

test("Individual transfers for a playlist send it as one job that carries them; Cancel sends nothing", async () => {
  await launch();
  await connect();
  const window = await quickAdd(PLAYLIST);
  await expect(window.getByText("This link is a playlist.")).toBeVisible();
  await expect(window.getByTestId("grouping")).toBeVisible();
  await radio(window, "Individual transfers").check();
  await pressClosing(window, window.getByRole("button", {name: "Add Downloads"}));
  await expect(popup.getByTestId("quick-result")).toHaveText("Added to DownloadPulse");
  // One job for the playlist, carrying the choice: its videos, once chosen, are each a job of their own.
  expect(dp.state.jobs).toHaveLength(1);
  expect(dp.state.jobs[0].body.source).toEqual({kind: "links", links: [PLAYLIST]});
  expect(dp.state.jobs[0].body.grouping).toBe("individual");
  // Its videos chosen in DownloadPulse, each is a job of its own and the playlist's job settles as
  // handed off: the list shows the videos, each with its own controls, and not the playlist.
  const member = (id, name) => dp.setJob(id, {id, submitted_at: new Date().toISOString(), display_name: "", name,
    source: {kind: "links"}, phase: "processing", reason: "downloading", actionability: "wait", paused_by: null,
    progress: null, estimate: null});
  member("job_m1", "First video");
  member("job_m2", "Second video");
  dp.setJob("job_1", {phase: "withdrawn", reason: "handed_off", actionability: "none"});
  const listed = popup.locator('[data-testid="jobs"] li[data-job-id]');
  await expect(listed).toHaveCount(2, {timeout: 15_000});
  await expect(popup.locator('li[data-job-id="job_1"]')).toHaveCount(0);
  await popup.locator('li[data-job-id="job_m1"]').getByRole("button", {name: "Pause"}).click();
  await expect.poll(() => dp.state.views.get("job_m1").reason).toBe("paused");
  expect(dp.state.views.get("job_m2").reason).toBe("downloading");
  await expect(popup.locator('li[data-job-id="job_m2"]').getByRole("button", {name: "Pause"})).toBeVisible();
  // Grouped: the same playlist goes without it.
  const grouped = await quickAdd(`${PLAYLIST} `);
  await pressClosing(grouped, grouped.getByRole("button", {name: "Add Downloads"}));
  await expect.poll(() => dp.state.jobs.length).toBe(2);
  expect(dp.state.jobs[1].body.grouping).toBeUndefined();
  // Individual transfers for ordinary links: one job each, none carrying it (nothing to hand on).
  const several = await quickAdd(`${A} ${B}`);
  await radio(several, "Individual transfers").check();
  await pressClosing(several, several.getByRole("button", {name: "Add Downloads"}));
  await expect.poll(() => dp.state.jobs.length).toBe(4);
  expect(dp.state.jobs.slice(2).map((job) => [job.body.source.links, job.body.grouping])).toEqual([[[A], undefined], [[B], undefined]]);
  const cancelled = await quickAdd(`${A} ${B}`);
  await pressClosing(cancelled, cancelled.getByRole("button", {name: "Cancel"}));
  await expect(popup.getByTestId("quick-result")).toHaveText("Nothing was sent.");
  expect(dp.state.jobs).toHaveLength(4);
});

test("a DownloadPulse that says it asks and then does not answer is sent nothing (never as before)", async () => {
  await launch();
  await connect();
  // Refused for its secured connection (the code at the top level, AUDIT-1.0.17 N5): trust lost says what
  // a send says (secure it again); unreadable just now, not sent. Every other failure, not sent.
  const NOT_SECURED = "Not sent: this connection to DownloadPulse needs securing again. Open the extension's popup to secure it.";
  const FAILED = "Couldn't send that to DownloadPulse.";
  for (const [fails, said] of [["error", FAILED], ["malformed", FAILED], ["nested", FAILED], ["lost", NOT_SECURED],
    ["busy", FAILED]]) {
    dp.state.intentFails = fails;
    const before = dp.state.intents.length;
    await quickAdd(`${VIDEO} ${B}`, {asks: false});
    // The question was put (and not answered) before anything is judged: the words alone may be the last try's.
    await expect.poll(() => dp.state.intents.length).toBe(before + 1);
    await expect(popup.getByTestId("quick-result"), fails).toHaveText(said);
    expect(dp.state.jobs).toHaveLength(0);
    expect(dp.state.submits).toBe(0);
  }
  expect(context.pages().some((page) => page.url().includes("/confirm/intent.html"))).toBe(false);
  // Answering again: asked, then sent. The one job there ever is was sent with the answer: links sent
  // as before (no question answered) would carry no scope.
  dp.state.intentFails = null;
  const window = await quickAdd(`${VIDEO} ${B}`);
  await pressClosing(window, window.getByRole("button", {name: "Add Downloads"}));
  await expect.poll(() => dp.state.jobs.length).toBe(1);
  expect(dp.state.jobs[0].body.acquisition_scopes).toEqual({[VIDEO]: "item"});
  expect(dp.state.submits).toBe(1);
});

test("nothing is asked for one ordinary link, nor by a DownloadPulse that does not ask", async () => {
  await launch();
  await connect();
  await quickAdd(A, {asks: false});
  await expect(popup.getByTestId("quick-result")).toHaveText("Added to DownloadPulse");
  expect(dp.state.jobs.at(-1).body.source).toEqual({kind: "links", links: [A]});
  expect(dp.state.intents).toEqual([[A]]);
  // An older DownloadPulse: the links go as one job, exactly as before; no window, no question.
  dp.state.submissionIntent = false;
  await popup.evaluate(() => chrome.storage.session.clear());
  await popup.reload();
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
  await quickAdd(`${VIDEO} ${B}`, {asks: false});
  await expect(popup.getByTestId("quick-result")).toHaveText("Added to DownloadPulse");
  expect(dp.state.jobs.at(-1).body.source).toEqual({kind: "links", links: [VIDEO, B]});
  expect(dp.state.jobs.at(-1).body.acquisition_scopes).toBeUndefined();
  expect(context.pages().some((page) => page.url().includes("/confirm/intent.html"))).toBe(false);
});

test("320 px wide, and right to left in Arabic: nothing overflows, the choices keep their shape", async () => {
  await launch(["--lang=ar"]);
  const ar = JSON.parse(readFileSync("_locales/ar/messages.json", "utf8"));
  const say = (key) => ar[key].message;
  await connect({connect: say("popupConnect"), agree: say("discloseAgree"), go: say("popupConnectAction"),
    later: say("captureOfferNo")});
  await popup.locator("#quick").fill(`${VIDEO} ${B}`);
  const opened = context.waitForEvent("page", {predicate: (page) => page.url().includes("/confirm/intent.html")});
  await popup.locator(".dp-quick").getByRole("button", {name: say("quickAddButton"), exact: true}).click();
  const window = await opened;
  await window.waitForLoadState();
  await expect(window.getByRole("button", {name: say("intentAdd")})).toBeVisible();
  // The window's direction is the shared localize()'s, as every extension page's: the same as the popup's.
  const shared = {window: await window.evaluate(() => [document.documentElement.dir, chrome.i18n.getUILanguage()]),
    popup: await popup.evaluate(() => [document.documentElement.dir, chrome.i18n.getUILanguage()])};
  expect(shared.window).toEqual(shared.popup);
  // Laid out right to left, as it is where the browser's language is Arabic.
  await window.evaluate(() => { document.documentElement.dir = "rtl"; });
  expect(await window.locator(".dp-intent__link").first().evaluate((el) => getComputedStyle(el).direction)).toBe("ltr");
  for (const width of [480, 320]) {
    await window.setViewportSize({width, height: 640});
    const units = await geometry(window);
    expect(units).toHaveLength(4);
    for (const unit of units) {
      expect(unit.centre).toBeLessThanOrEqual(1);
      expect(unit.edge).toBeLessThanOrEqual(0.5);
      expect(unit.overflow).toBeLessThanOrEqual(0);
    }
    // Every radio in the window on one column, across both questions.
    for (const unit of units) expect(Math.abs(unit.radioX - units[0].radioX)).toBeLessThanOrEqual(0.5);
    await settled(window); await window.screenshot({path: `${SHOTS}/ext-ar-rtl-${width}.png`, fullPage: true});
  }
  await pressClosing(window, window.getByRole("button", {name: say("popupCancel")}));
  expect(dp.state.jobs).toHaveLength(0);
});
