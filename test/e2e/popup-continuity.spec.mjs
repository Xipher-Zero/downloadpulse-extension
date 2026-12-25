// SPDX-License-Identifier: GPL-2.0-or-later
// The popup opens on what this browser session already holds (1.0.22): its list, in the queue order
// DownloadPulse last gave, drawn while every answer is still on its way; what comes then is put in place
// without a blank list, and a read that fails takes nothing away. The answers are held by the fake
// (``hold``) and let go by the test, so what is seen before one is seen before it. Same port rule as
// onboarding.spec.mjs (local.mjs).
import {test, expect, chromium} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");
const A = "http://127.0.0.1:8095";
// Well within the extension's own 8 s for a request: a list that waited for one is not there by then.
const AT_ONCE = {timeout: 4_000};

test.beforeAll(requireLocalPortFree);

let dp, other, context, profile, popup;

test.beforeEach(async () => {
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  dp.state.queueOrder = true;
  other = null;
  profile = await mkdtemp(join(tmpdir(), "dp-ext-continuity-"));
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
});

test.afterEach(async () => {
  await context.close();
  await rm(profile, {recursive: true, force: true});
  await dp.close();
  await other?.close();
});

async function connected() {
  dp.answer("approved");
  await popup.getByRole("button", {name: "Not now"}).click({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
}

/** Downloads this browser sent earlier, as ``fake`` lists them. */
function lists(fake, ...ids) {
  for (const [index, id] of ids.entries()) {
    fake.setJob(id, {id, submitted_at: new Date(Date.UTC(2026, 11, 20, 10, index)).toISOString(), display_name: `${id}.zip`,
      name: `${id}.zip`, source: {kind: "link"}, phase: "accepted", reason: "queued", actionability: "wait", paused_by: null,
      progress: null, estimate: null});
  }
}

const rows = () => popup.locator("li.dp-job");
const placed = (server) => popup.locator(`li.dp-job--movable[data-server="${server}"]`)
  .evaluateAll((all) => all.map((row) => row.dataset.jobId));
const session = (key) => popup.evaluate(async (name) => (await chrome.storage.session.get(name))[name], key);
/** From now on, the fewest rows the list had at any drawing. */
const watchRows = () => popup.evaluate(() => {
  const list = document.querySelector('[data-testid="jobs"]');
  window.fewest = list.children.length;
  new MutationObserver(() => { window.fewest = Math.min(window.fewest, list.children.length); }).observe(list, {childList: true});
});

test("opened again while no server answers: the list is there in its order at once; what comes is put in place without a blank", async () => {
  await connected();
  lists(dp, "a1", "a2", "a3");
  dp.state.queue = ["a3", "a1"];
  other = await fakeDownloadPulse();
  other.state.queueOrder = true;
  lists(other, "b1", "b2");
  other.state.queue = ["b2", "b1"];
  const B = `http://localhost:${other.port}`;
  await popup.getByTestId("add-server").click();
  await expect(popup.locator('section[data-state="not_found"]')).toBeVisible({timeout: 10_000});
  await popup.getByLabel("Server address").filter({visible: true}).fill(B);
  await popup.getByRole("button", {name: "Connect to server"}).click();
  await expect(popup.getByTestId("code")).toBeVisible();
  other.answer("approved");
  await expect(rows()).toHaveCount(5, {timeout: 15_000});
  await expect.poll(() => placed(A), {timeout: 15_000}).toEqual(["a3", "a1"]);
  await expect.poll(() => placed(B), {timeout: 15_000}).toEqual(["b2", "b1"]);
  const before = await rows().evaluateAll((all) => all.map((row) => row.dataset.jobId));

  // The background stopped, as after a while unused; no answer from either server; the popup opened again.
  const release = {a: [dp.hold("jobs"), dp.hold("queue")], b: [other.hold("jobs"), other.hold("queue")]};
  const cdp = await context.newCDPSession(popup);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await popup.reload();
  await expect(rows()).toHaveCount(5, AT_ONCE);
  expect(await rows().evaluateAll((all) => all.map((row) => row.dataset.jobId))).toEqual(before);
  expect([await placed(A), await placed(B)]).toEqual([["a3", "a1"], ["b2", "b1"]]);
  await watchRows();
  // Both were asked, neither waiting for the other, and neither has answered.
  await expect.poll(() => [dp.state.waiting.queue, other.state.waiting.queue]).toEqual([1, 1]);

  // One answers: its rows move, while the other is still silent.
  other.state.queue = ["b1", "b2"];
  release.b.forEach((go) => go());
  await expect.poll(() => placed(B)).toEqual(["b1", "b2"]);
  expect(dp.state.waiting.queue).toBe(1);
  expect(await placed(A)).toEqual(["a3", "a1"]);
  // Then the other, with a changed order and one more download.
  dp.state.queue = ["a1", "a3"];
  lists(dp, "a4");
  release.a.forEach((go) => go());
  await expect.poll(() => placed(A)).toEqual(["a1", "a3"]);
  await expect(rows()).toHaveCount(6, {timeout: 15_000});
  expect(await popup.evaluate(() => window.fewest)).toBe(5);
});

test("an order that cannot be read leaves the one shown; an empty one DownloadPulse gives replaces it, and no change is no empty list", async () => {
  await connected();
  lists(dp, "a1", "a2", "a3");
  dp.state.queue = ["a3", "a1"];
  await expect.poll(() => placed(A), {timeout: 15_000}).toEqual(["a3", "a1"]);
  dp.state.queueFail = true;
  await popup.reload();
  const reads = dp.state.queueReads;
  await expect.poll(() => dp.state.queueReads, {timeout: 15_000}).toBeGreaterThan(reads + 1);       // one has failed by now
  expect(await placed(A)).toEqual(["a3", "a1"]);
  expect(await session(`queueShown@${A}`)).toEqual(["a3", "a1"]);
  // DownloadPulse's own empty order: no row can be moved any more; every listing since had nothing new, and every row is there.
  await watchRows();
  dp.state.queue = [];
  dp.state.queueFail = false;
  await expect.poll(() => placed(A), {timeout: 15_000}).toEqual([]);
  expect(await session(`queueShown@${A}`)).toEqual([]);
  await expect(rows()).toHaveCount(3);
  expect(await popup.evaluate(() => window.fewest)).toBe(3);
});

test("nothing held yet: no claim that nothing was sent until DownloadPulse has listed", async () => {
  const release = dp.hold("jobs");
  await connected();
  await expect.poll(() => dp.state.waiting.jobs).toBeGreaterThan(0);
  await expect(rows()).toHaveCount(0);
  await expect(popup.getByTestId("list-empty")).toBeHidden();
  release();
  await expect(popup.getByTestId("list-empty")).toBeVisible({timeout: 15_000});
});

test("a download that changes while another is held by its handle does not take the handle away", async () => {
  await connected();
  lists(dp, "a1", "a2", "a3");
  dp.state.queue = ["a3", "a2", "a1"];
  await expect.poll(() => placed(A), {timeout: 15_000}).toEqual(["a3", "a2", "a1"]);
  const at = async (id) => {
    const box = await popup.locator(`.dp-job__handle[data-job="${id}"]`).boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  await popup.mouse.move(...await at("a3"));
  await popup.mouse.down();
  await popup.mouse.move(...await at("a2"), {steps: 4});
  await expect.poll(() => placed(A)).toEqual(["a2", "a3", "a1"]);
  dp.setJob("a1", {name: "renamed.zip", display_name: "renamed.zip"});
  await expect.poll(async () => (await session(`jobs@${A}`)).a1.name, {timeout: 15_000}).toBe("renamed.zip");
  await popup.waitForTimeout(300);                             // a drawing for it would have been made by now
  await expect(popup.locator("li.dp-job--dragging")).toHaveAttribute("data-job-id", "a3");
  expect(await placed(A)).toEqual(["a2", "a3", "a1"]);
  await popup.mouse.up();
  await expect.poll(() => dp.state.moves.at(-1)).toEqual({order: ["a2", "a3", "a1"], expected: ["a3", "a2", "a1"]});
  await expect.poll(() => placed(A)).toEqual(["a2", "a3", "a1"]);
  await expect(popup.locator('li.dp-job[data-job-id="a1"]')).toContainText("renamed.zip");
});
