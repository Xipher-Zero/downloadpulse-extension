// SPDX-License-Identifier: GPL-2.0-or-later
// B3-3 (operator, 2026-12-12): a playlist sent from this browser that DownloadPulse holds at its
// Select entries is chosen here, in DownloadPulse's own small window (background/choose.ts,
// confirm/choose.html), within the browser API's boundaries: its own job, DownloadPulse's own
// entries by their ids, answered only where DownloadPulse says this browser may.
import {test, expect, chromium} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");
const SHOTS = process.env.DP_SHOTS || "test-results/b33";
const LINK = "https://example.com/files/playlist.zip";
const ENTRIES = [
  {entry_id: "e1", name: "Zombie Outbreak_ 14 Days Lost At Sea In A Lifeboat [Dwj768dt7g4].webm", size_bytes: 0},
  {entry_id: "e2", name: "Zombie Outbreak_ 15 Days At The Lighthouse That Calls The Zombies [Uf00000000a].webm", size_bytes: 0},
  {entry_id: "e3", name: "Zombie Outbreak_ Ep. 5 [Day 70_100] Washed Up On A Zombie Island [U6b0000000b].webm", size_bytes: 0},
];

test.beforeAll(requireLocalPortFree);

let dp, context, profile, popup;

test.beforeEach(async ({}, testInfo) => {
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  profile = await mkdtemp(join(tmpdir(), "dp-ext-choose-"));
  context = await chromium.launchPersistentContext(profile, {
    // The modal's own test measures the real window (B2-2): no emulated viewport there.
    channel: "chromium", headless: true, viewport: testInfo.title.startsWith("held") ? null : {width: 1000, height: 800},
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

/** A download sent from here, then held by DownloadPulse for its videos to be chosen; the window that opens. */
async function held(selection = {}) {
  await popup.locator("#quick").fill(LINK);
  await popup.locator(".dp-quick").getByRole("button", {name: "Add", exact: true}).click();
  await expect.poll(() => dp.state.views.size, {timeout: 15_000}).toBe(1);
  const opened = context.waitForEvent("page", {predicate: (page) => page.url().includes("/confirm/choose.html"), timeout: 20_000});
  dp.awaitChoice("job_1", {manifest_id: "m-1", title: "Season .1 At Sea", entries: ENTRIES, ...selection});
  const window = await opened;
  await window.waitForLoadState();
  await expect(window.getByRole("heading", {name: "Select Entries"})).toBeVisible();
  return window;
}

const boxes = (window) => window.getByTestId("entries").getByRole("checkbox");

test("held at Select entries: the choice opens by itself, drawn as DP's modal; Confirm chooses the selected videos", async () => {
  dp.state.appearance = {mode: "light", dark_palette: "debridpulse-dark", light_palette: "gruvbox-light"};
  const window = await held();
  await expect(window.getByTestId("playlist")).toHaveText("Season .1 At Sea");
  await expect(boxes(window)).toHaveCount(3);
  for (const box of await boxes(window).all()) await expect(box).toBeChecked();          // all selected, as DP starts
  await expect(window.getByTestId("count")).toHaveText("3 of 3 entries selected");
  await expect(window.getByRole("button", {name: "Deselect All"})).toBeVisible();
  await expect(window.getByTestId("hint")).toHaveText("Only the selected videos are downloaded. Nothing downloads until you confirm.");
  // DP's modal: the server's theme; Cancel Transfer at the footer's start, Close and Confirm at its end;
  // the window drawn to its content with nothing scrolling.
  const shape = await window.evaluate(async () => {
    const footer = document.querySelector(".dp-modal__footer");
    const f = footer.getBoundingClientRect(), style = getComputedStyle(footer);
    const at = (action) => document.querySelector(`[data-action="${action}"]`).getBoundingClientRect();
    const frame = await chrome.windows.getCurrent();
    return {palette: document.documentElement.dataset.palette, footerRule: style.borderTopWidth,
      cancelAtStart: Math.abs(at("cancel").left - (f.left + parseFloat(style.paddingLeft))) <= 1,
      confirmAtEnd: Math.abs(at("confirm").right - (f.right - parseFloat(style.paddingRight))) <= 1,
      closeBeforeConfirm: at("close").right <= at("confirm").left, oneRow: Math.abs(at("cancel").top - at("confirm").top) <= 1,
      windowType: frame.type, noScroll: document.documentElement.scrollHeight <= innerHeight
        && document.documentElement.scrollWidth <= innerWidth};
  });
  expect(shape).toEqual({palette: "gruvbox-light", footerRule: "1px", cancelAtStart: true, confirmAtEnd: true,
    closeBeforeConfirm: true, oneRow: true, windowType: "popup", noScroll: true});
  await window.screenshot({path: `${SHOTS}/ext-choose-ltr.png`});
  // One left out; Deselect All and Select All toggle every one; none selected, Confirm waits.
  await boxes(window).nth(1).uncheck();
  await expect(window.getByTestId("count")).toHaveText("2 of 3 entries selected");
  await window.getByRole("button", {name: "Select All"}).click();
  await expect(window.getByTestId("count")).toHaveText("3 of 3 entries selected");
  await window.getByRole("button", {name: "Deselect All"}).click();
  await expect(window.getByRole("button", {name: "Confirm"})).toBeDisabled();
  await boxes(window).nth(0).check();
  await boxes(window).nth(2).check();
  const closed = window.waitForEvent("close");
  await window.getByRole("button", {name: "Confirm"}).click();
  await closed;
  // Exactly DownloadPulse's own entries, by their ids, for its own pending choice.
  expect(dp.state.chosen).toEqual([{job: "job_1", manifest_id: "m-1", entry_ids: ["e1", "e3"]}]);
  await expect(popup.getByText("Waiting for you to choose videos")).toHaveCount(0, {timeout: 15_000});
});

test("opened by itself, it takes no early answer: it starts on Close, and Confirm and Cancel Transfer wait until it has been in front a moment", async () => {
  // R2-1 (1.0.15 audit): hands already on the keyboard or mouse when the window comes up must not
  // answer it. In this window only, the one 600 ms wait (armed.ts) is held until the test lets that
  // moment pass, so "before the moment" is exact; everything else, and every input, is real. (That an
  // armed Confirm sends exactly the selected entries is the first test's.)
  await context.addInitScript(() => {
    if (!location.pathname.endsWith("/confirm/choose.html")) return;
    const waits = new Map(), wait = window.setTimeout.bind(window), unwait = window.clearTimeout.bind(window);
    let next = -1;
    window.setTimeout = (fn, ms, ...rest) => {
      if (ms !== 600) return wait(fn, ms, ...rest);
      waits.set(next, fn);
      return next--;
    };
    window.clearTimeout = (id) => (waits.delete(id) ? undefined : unwait(id));
    window.__momentPasses = () => { const due = [...waits.values()]; waits.clear(); for (const fn of due) fn(); return due.length; };
  });
  await popup.locator("#quick").fill(LINK);
  await popup.locator(".dp-quick").getByRole("button", {name: "Add", exact: true}).click();
  await expect.poll(() => dp.state.views.size, {timeout: 15_000}).toBe(1);
  const opened = context.waitForEvent("page", {predicate: (page) => page.url().includes("/confirm/choose.html"), timeout: 20_000});
  dp.awaitChoice("job_1", {manifest_id: "m-1", title: "Season .1 At Sea", entries: ENTRIES});
  const window = await opened;
  await window.waitForLoadState();
  const confirm = window.getByRole("button", {name: "Confirm"});
  const cancel = window.getByRole("button", {name: "Cancel Transfer"});
  const press = async (button) => {                    // a real (trusted) click, whatever the button's state
    const at = await button.boundingBox();
    await window.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  };
  const untouched = () => {
    expect(dp.state.chosen).toEqual([]);
    expect(dp.state.views.get("job_1").phase).not.toBe("withdrawn");
  };
  await expect(boxes(window)).toHaveCount(3);
  for (const box of await boxes(window).all()) await expect(box).toBeChecked();          // still all selected
  await expect(window.getByRole("button", {name: "Close"})).toBeFocused();
  await expect(confirm).toBeDisabled();
  await expect(cancel).toBeDisabled();
  await press(confirm);
  await press(cancel);
  untouched();
  // In front the whole moment: both answer. Losing the front takes them back, and coming back waits the
  // whole moment again: a click before it is over still answers nothing.
  expect(await window.evaluate(() => window.__momentPasses())).toBe(1);   // the one 600 ms wait, now over
  await expect(confirm).toBeEnabled();
  await expect(cancel).toBeEnabled();
  await window.evaluate(() => dispatchEvent(new FocusEvent("blur")));
  await expect(confirm).toBeDisabled();
  await expect(cancel).toBeDisabled();
  await window.evaluate(() => dispatchEvent(new FocusEvent("focus")));
  await press(confirm);
  await press(cancel);
  await window.keyboard.press("Enter");                // and keys, wherever the clicks left the focus
  await window.keyboard.press("Space");
  untouched();
  expect(await window.evaluate(() => window.__momentPasses())).toBe(1);   // only the latest wait is still pending
  await expect(confirm).toBeEnabled();
  untouched();
});

test("its row says it waits and opens the choice again; Close decides nothing; Cancel Transfer removes it", async () => {
  const window = await held();
  // Closing decides nothing: it keeps waiting, said on its row, whose Choose opens it again.
  const closed = window.waitForEvent("close");
  await window.getByRole("button", {name: "Close"}).click();
  await closed;
  expect(dp.state.chosen).toEqual([]);
  await expect(popup.getByText("Waiting for you to choose videos")).toBeVisible({timeout: 15_000});
  const again = context.waitForEvent("page", {predicate: (page) => page.url().includes("/confirm/choose.html")});
  await popup.getByRole("button", {name: "Choose videos"}).click();
  const reopened = await again;
  await reopened.waitForLoadState();
  await expect(boxes(reopened)).toHaveCount(3);
  const gone = reopened.waitForEvent("close");
  await reopened.getByRole("button", {name: "Cancel Transfer"}).click();
  await gone;
  expect(dp.state.chosen).toEqual([]);
  await expect.poll(() => dp.state.views.get("job_1").phase).toBe("withdrawn");
});

test("where DownloadPulse says this browser may not choose, it says to choose there; a refusal keeps the window open", async () => {
  const window = await held({decidable: false});
  await expect(window.getByTestId("hint")).toHaveText("Choose this playlist's videos in DownloadPulse.");
  for (const box of await boxes(window).all()) await expect(box).toBeDisabled();
  await expect(window.getByRole("button", {name: "Confirm"})).toBeHidden();
  await expect(window.getByRole("button", {name: "Cancel Transfer"})).toBeHidden();
  await window.getByRole("button", {name: "Close"}).click();
  // Refused when answered (too many unfinished downloads): said, and the choice stays to narrow.
  dp.state.selections.get("job_1").decidable = true;
  dp.state.chooseRefuse = "client_job_limit";
  const again = context.waitForEvent("page", {predicate: (page) => page.url().includes("/confirm/choose.html")});
  await popup.getByRole("button", {name: "Choose videos"}).click({timeout: 15_000});
  const retry = await again;
  await retry.waitForLoadState();
  await retry.getByRole("button", {name: "Confirm"}).click();
  await expect(retry.getByTestId("error")).toHaveText(
    "This browser has too many unfinished downloads. Choose fewer videos, or try again later.");
  await expect(retry.getByRole("button", {name: "Confirm"})).toBeEnabled();
  expect(dp.state.chosen).toEqual([]);
});
