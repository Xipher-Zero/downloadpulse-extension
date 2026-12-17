// SPDX-License-Identifier: GPL-2.0-or-later
// A removed connection's sent downloads (1.0.19, H), in the popup: removed (here, DownloadPulse's own
// 401 for a browser disconnected there), the server's rows leave the list; connected again to the same
// DownloadPulse with the same account, they come back in their order as history -- a finished one as
// it ended, an unfinished one saying its status is unavailable -- with no control but Remove from
// list, and nothing is ever asked about them. The new connection's own downloads are listed above
// them. DownloadPulse lists each connection's own downloads only (external/service.py, client =
// token): the fake is made to answer the new connection's listing with none of the earlier ones.
import {test, expect, chromium} from "@playwright/test";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {fakeSite} from "./fake-site.mjs";
import {approveConnection} from "./fake-trust.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const BUILT = resolve(process.env.DP_EXT_DIR || "dist/chromium");

test.beforeAll(requireLocalPortFree);

let dp, site, context, profile, extension, popup, worker;

async function grantedCopy() {
  const copy = await mkdtemp(join(tmpdir(), "dp-ext-history-build-"));
  await cp(BUILT, copy, {recursive: true});
  const manifest = JSON.parse(await readFile(join(copy, "manifest.json"), "utf8"));
  manifest.permissions = [...manifest.permissions, "downloads"];
  delete manifest.optional_permissions;
  await writeFile(join(copy, "manifest.json"), JSON.stringify(manifest));
  return copy;
}

// Una's account's correspondence (AUDIT-1.0.17 R2-1), and another account's (Otto's).
const UNA = "unaCorrespondence00001", OTTO = "ottoCorrespondence0002";

async function start(options = {}) {
  dp = await fakeDownloadPulse({port: LOCAL_PORT, ...options});
  dp.state.correspondence = UNA;
  site = await fakeSite();
  profile = await mkdtemp(join(tmpdir(), "dp-ext-history-"));
  extension = await grantedCopy();
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, viewport: {width: 1000, height: 800}, acceptDownloads: true,
    args: [...LOCAL_ARGS, `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup/popup.html`);
}

test.afterEach(async () => {
  await context?.close();
  await rm(profile, {recursive: true, force: true});
  await rm(extension, {recursive: true, force: true});
  await dp?.close();
  await site?.close();
  context = dp = site = undefined;
});

/**
 * Once a pairing is approved: the setup's downloads question when it is asked, then connected (its
 * status row shown; the account is in the collapsed "Connection details", so read, not seen).
 */
async function settled() {
  const send = popup.getByRole("button", {name: "Send them to DownloadPulse"});
  await expect(send.or(popup.getByTestId("reach")).filter({visible: true})).toBeVisible({timeout: 15_000});
  if (await send.isVisible()) await send.click();
  await expect(popup.getByTestId("reach")).toBeVisible({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
}

/** Connect to the DownloadPulse on this computer through the popup, browser downloads sent to it. */
async function connect() {
  await popup.getByRole("button", {name: "Connect to DownloadPulse", exact: true}).click();
  await popup.getByRole("button", {name: "Agree and continue"}).click();
  await popup.getByRole("button", {name: "Connect", exact: true}).click();
  await approveConnection(popup, dp, expect);
  await settled();
}

async function download(id) {
  const page = await context.newPage();
  await page.goto(`${site.base}/downloads`);
  await page.locator(`#${id}`).click();
  return page;
}

const connectionsKept = () => worker.evaluate(async () =>
  Object.keys((await chrome.storage.local.get("connections")).connections ?? {}));

/** Connected again through the popup's own "Connect again" (offered once removed), as a person does. */
async function connectAgain() {
  await popup.getByRole("button", {name: "Connect again", exact: true}).click();
  const agree = popup.getByRole("button", {name: "Agree and continue"});
  const connectButton = popup.getByRole("button", {name: "Connect", exact: true});
  // Whichever step comes next (the disclosure is asked once): taken as it comes, then approved there.
  for (let step = 0; step < 2; step++) {
    await popup.waitForTimeout(800);
    if (await agree.isVisible()) await agree.click();
    else if (await connectButton.isVisible()) await connectButton.click();
  }
  await approveConnection(popup, dp, expect);
  await settled();
}

test("removed and connected again: its sent downloads come back in order, as history, and only leave by Remove from list", async () => {
  test.setTimeout(90_000);
  await start();
  const rows = popup.locator('[data-testid="jobs"] li[data-job-id]');
  await connect();
  dp.state.settleAs = {phase: "completed", reason: null, actionability: "none"};
  await download("pdf");
  await expect(rows).toHaveCount(1, {timeout: 15_000});
  dp.state.settleAs = null;
  await download("big");
  await expect(rows).toHaveCount(2, {timeout: 15_000});
  await expect(rows.first()).toContainText("big.bin");

  // Removed in DownloadPulse: its 401, and forgotten here -- its rows leave the list.
  dp.state.revoked = true;
  await popup.reload();
  await expect(popup.getByTestId("failure")).toHaveText("This browser was disconnected in DownloadPulse.", {timeout: 15_000});
  await expect.poll(connectionsKept, {timeout: 15_000}).toEqual([]);
  await expect(rows).toHaveCount(0);

  // Connected again, same DownloadPulse and account: the new connection lists none of the earlier
  // downloads (DownloadPulse's own boundary), and they come back as history, in their order.
  dp.state.revoked = false;
  dp.state.views.clear();
  await connectAgain();
  const asked = dp.state.requests.length;
  await expect(rows).toHaveCount(2, {timeout: 15_000});
  await expect(rows.nth(0)).toHaveAttribute("data-history", "true");
  await expect(rows.nth(0)).toContainText("big.bin");
  await expect(rows.nth(0).getByTestId("state")).toHaveText("Sent before reconnecting; status unavailable");
  await expect(rows.nth(1)).toHaveAttribute("data-history", "true");
  await expect(rows.nth(1)).toContainText("manual.pdf");
  await expect(rows.nth(1).getByTestId("state").first()).toHaveText("Done");
  // No control acts on them, no figures are shown as current: Remove from list only.
  await expect(rows.nth(0).getByRole("button")).toHaveCount(1);
  await expect(rows.nth(0).getByRole("button", {name: "Remove from list"})).toHaveCount(1);
  await expect(rows.nth(0).locator('[data-testid="percent"], .dp-job__bar')).toHaveCount(0);

  // The new connection's own download is listed above them, live; nothing is ever asked about the old ones.
  await download("pdf");
  await expect(rows).toHaveCount(3, {timeout: 15_000});
  await expect(rows.nth(0)).not.toHaveAttribute("data-history", "true");
  await popup.waitForTimeout(2500);
  expect(dp.state.requests.slice(asked).filter((item) => /\/jobs\/job_[12](\/|$)/.test(item.path))).toEqual([]);

  // Remove from list: gone for good, across the popup opening again.
  await rows.nth(1).hover();
  await rows.nth(1).getByRole("button", {name: "Remove from list"}).click();
  await expect(rows).toHaveCount(2);
  await popup.reload();
  await expect(rows).toHaveCount(2, {timeout: 15_000});
  await expect(popup.locator('li[data-history="true"]')).toHaveCount(1);
  await expect(popup.locator('li[data-history="true"]')).toContainText("manual.pdf");

  // Remove from list on Una's restored row, pressed after the connection changed to another account
  // whose own history holds the same download ID (job_1): Una's row leaves Una's history, never the other's.
  const kept = () => worker.evaluate(async () => Object.fromEntries(Object.entries(await chrome.storage.local.get(null))
    .filter(([key]) => key.startsWith("accountHistory@")).map(([key, value]) => [key.split("#")[1], value.rows.map((row) => row.id)])));
  await expect.poll(kept).toEqual({[UNA]: ["job_1"]});
  await popup.evaluate(async (otto) => {
    const button = document.querySelector('li[data-history="true"] button[data-job-action="forget"]');
    const {connections} = await chrome.storage.local.get("connections");
    const [server] = Object.keys(connections);
    connections[server] = {...connections[server], account: "Otto", correspondence: otto};
    await chrome.storage.local.set({connections, [`accountHistory@${server}#${otto}`]: {server, correspondence: otto,
      at: Date.now(), rows: [{id: "job_1", cursor: 1, submitted_at: null, display_name: "other.bin", name: null, phase: "completed"}]}});
    button.click();
  }, OTTO);
  await expect.poll(kept, {timeout: 15_000}).toEqual({[OTTO]: ["job_1"]});

  // Clear, pressed after the connection changed back to Una, whose history again holds job_1: the
  // drawn list's restored rows (Otto's) leave Otto's history, never Una's.
  await expect(popup.locator('li[data-history="true"]')).toContainText("other.bin", {timeout: 15_000});
  await expect(popup.getByTestId("clear-list")).toBeEnabled();
  await popup.evaluate(async (una) => {
    const button = document.querySelector('[data-testid="clear-list"]');
    const {connections} = await chrome.storage.local.get("connections");
    const [server] = Object.keys(connections);
    connections[server] = {...connections[server], account: "Una", correspondence: una};
    await chrome.storage.local.set({connections, [`accountHistory@${server}#${una}`]: {server, correspondence: una,
      at: Date.now(), rows: [{id: "job_1", cursor: 1, submitted_at: null, display_name: "manual.pdf", name: null, phase: "completed"}]}});
    button.click();
  }, UNA);
  await expect.poll(kept, {timeout: 15_000}).toEqual({[UNA]: ["job_1"]});
});

test("moved in DownloadPulse's queue from the popup: removed and connected again, the rows come back in the order shown", async () => {
  test.setTimeout(90_000);
  await start();
  dp.state.queueOrder = true;
  const rows = popup.locator('[data-testid="jobs"] li[data-job-id]');
  await connect();
  await download("pdf");
  await expect(rows).toHaveCount(1, {timeout: 15_000});
  await download("big");
  await expect(rows).toHaveCount(2, {timeout: 15_000});
  dp.state.queue = ["job_2", "job_1"];
  await popup.reload();
  // Newest change first, then moved: the person puts big.bin below manual.pdf (Alt+Down on its handle).
  await expect(rows.first()).toContainText("big.bin", {timeout: 15_000});
  await popup.locator('.dp-job__handle[data-job="job_2"]').focus();
  await popup.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => dp.state.queue, {timeout: 15_000}).toEqual(["job_1", "job_2"]);
  await expect(rows.first()).toContainText("manual.pdf");
  await expect(rows.nth(1)).toContainText("big.bin");

  dp.state.revoked = true;
  await popup.reload();
  await expect.poll(connectionsKept, {timeout: 15_000}).toEqual([]);
  await expect(rows).toHaveCount(0);
  dp.state.revoked = false;
  dp.state.views.clear();
  dp.state.queue = [];
  await connectAgain();
  // As shown before removal, not by change: manual.pdf, then big.bin -- history only, no handle.
  await expect(rows).toHaveCount(2, {timeout: 15_000});
  await expect(rows.nth(0)).toHaveAttribute("data-history", "true");
  await expect(rows.nth(0)).toContainText("manual.pdf");
  await expect(rows.nth(1)).toContainText("big.bin");
  await expect(popup.locator('li[data-history="true"] .dp-job__handle')).toHaveCount(0);
});
