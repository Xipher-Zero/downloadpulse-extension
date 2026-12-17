// SPDX-License-Identifier: GPL-2.0-or-later
// 1.0.2: browser downloads sent to DownloadPulse instead, against the fake DownloadPulse and a
// fake site. The "downloads" permission is optional in the real extension (asked from the
// person's own click, which a test cannot answer: it is the browser's own prompt), so these
// tests load a copy of the build where it is granted at load; everything else is the build.
// Same port rule as onboarding.spec.mjs (local.mjs).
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

/** The build, with "downloads" granted at load (see the header). */
async function grantedCopy() {
  const copy = await mkdtemp(join(tmpdir(), "dp-ext-capture-build-"));
  await cp(BUILT, copy, {recursive: true});
  const manifest = JSON.parse(await readFile(join(copy, "manifest.json"), "utf8"));
  manifest.permissions = [...manifest.permissions, "downloads"];
  delete manifest.optional_permissions;
  await writeFile(join(copy, "manifest.json"), JSON.stringify(manifest));
  return copy;
}

/**
 * ``secure``: this DownloadPulse on this computer secures the connection (AC-01), compared and approved
 * as a person does. A sign-in goes to DownloadPulse on this computer only over that (D-T2, D-T8).
 */
async function connect(answer, {secure = false} = {}) {
  dp.state.secure = secure;
  popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup/popup.html`);
  await popup.getByRole("button", {name: "Connect to DownloadPulse", exact: true}).click();
  await popup.getByRole("button", {name: "Agree and continue"}).click();
  await popup.getByRole("button", {name: "Connect", exact: true}).click();
  await approveConnection(popup, dp, expect);
  await expect(popup.getByText("Send downloads to DownloadPulse?")).toBeVisible({timeout: 15_000});
  await popup.getByRole("button", {name: answer}).click();
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
}

/** The browser's own list of downloads, as the extension sees it. */
const browserDownloads = () => worker.evaluate(() => chrome.downloads.search({}).then((items) =>
  items.map(({url, state, paused}) => ({url, state, paused}))));

/** The browser's own copy of big.bin, if it is still in its list. */
const bigInBrowser = async () => (await browserDownloads()).find((item) => item.url.endsWith("/dl/big.bin"));

/** Start a download the way a person does: a click on an attachment link on a page. */
async function download(id, base = site.base) {
  const page = await context.newPage();
  await page.goto(`${base}/downloads`);
  await page.locator(`#${id}`).click();
  return page;
}

test.beforeEach(async () => {
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  site = await fakeSite();
  profile = await mkdtemp(join(tmpdir(), "dp-ext-capture-"));
  extension = await grantedCopy();
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, viewport: {width: 1000, height: 800}, acceptDownloads: true,
    args: [...LOCAL_ARGS, `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
});

test.afterEach(async () => {
  await context.close();
  await rm(profile, {recursive: true, force: true});
  await rm(extension, {recursive: true, force: true});
  await dp.close();
  await site.close();
});

test("turned on during setup, a download goes to DownloadPulse with its sign-in and page, and leaves the browser @ci", async () => {
  await connect("Send them to DownloadPulse", {secure: true});
  await expect(popup.getByTestId("capture-main")).toBeChecked();
  await context.addCookies([{name: "SESSION", value: "signed-in-as-una", domain: "127.0.0.1", path: "/"}]);
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  const {body} = dp.state.jobs[0];
  expect(body.source).toEqual({kind: "links", links: [`${site.base}/dl/big.bin`]});
  expect(body.referrer).toBe(`${site.base}/downloads`);
  // This DownloadPulse is on this computer (plain HTTP allowed there): the sign-in goes with it, only over
  // the secured connection the person compared and approved -- sealed, nothing beside the envelope (AC-01, D-T2).
  expect(body.cookies.map((cookie) => [cookie.name, cookie.value])).toEqual([["SESSION", "signed-in-as-una"]]);
  expect(dp.state.requests.find((item) => item.method === "POST" && item.path === "/api/browser/v1/jobs"))
    .toMatchObject({sent: ["sealed"], sealed: "jobs.submit", cookies: 1});
  // Accepted is not yet downloaded (1.0.3): the browser's copy is held, paused, in its list ...
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 10_000}).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await bigInBrowser())?.paused).toBe(true);
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  // ... until DownloadPulse has it: then it is cancelled and off the browser's list.
  dp.setJob("job_1", {phase: "completed", reason: null, actionability: "none"});
  await expect.poll(async () => (await bigInBrowser()) === undefined, {timeout: 15_000}).toBe(true);
});

test("1.0.17 F: a download the browser was led elsewhere to fetch goes with where it was asked for, to a DownloadPulse that takes it", async () => {
  dp.state.resourceNaming = true;
  await connect("Send them to DownloadPulse", {secure: true});
  await download("released");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  const fetched = `${site.base}/dl/4c4cb977-3e5e-4e22-b9e4-4e230440fcd8?sig=signed-capability`;
  const asked = `${site.base}/releases/download/v0.7.5/vodka-v0.7.5-linux-amd.tar.gz`;
  const {body} = dp.state.jobs[0];
  // What is fetched is still the address the browser was led to; where it was asked for goes beside it.
  expect(body.source).toEqual({kind: "links", links: [fetched]});
  expect(body.resource_addresses).toEqual({[fetched]: asked});
  // Handed off as ever: the browser's copy is held, paused, until DownloadPulse has it.
  await expect.poll(async () => (await browserDownloads()).find((item) => item.url === asked)?.paused,
    {timeout: 10_000}).toBe(true);
  dp.setJob("job_1", {phase: "completed", reason: null, actionability: "none"});
  await expect.poll(async () => (await browserDownloads()).some((item) => item.url === asked), {timeout: 15_000}).toBe(false);
  // A download fetched where it was asked for carries nothing beside it ...
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(2);
  expect(dp.state.jobs[1].body.resource_addresses).toBeUndefined();
  // ... and a DownloadPulse that does not take it is sent the link alone.
  dp.state.resourceNaming = false;
  await worker.evaluate(() => chrome.storage.session.get(null).then((all) =>
    chrome.storage.session.remove(Object.keys(all).filter((key) => key.startsWith("capabilities@")))));
  await download("released");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(3);
  expect(dp.state.jobs[2].body.source).toEqual({kind: "links", links: [fetched]});
  expect(dp.state.jobs[2].body.resource_addresses).toBeUndefined();
});

// AUDIT-1.0.17 R2-D2: where a download was asked for is naming context only; it never costs the download.
test("1.0.17 F: asked for at an address over 8192 characters, the download still goes, its link alone", async () => {
  dp.state.resourceNaming = true;
  await connect("Send them to DownloadPulse", {secure: true});
  await download("released-long");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  const fetched = `${site.base}/dl/4c4cb977-3e5e-4e22-b9e4-4e230440fcd8?sig=signed-capability`;
  expect(dp.state.jobs[0].body.source).toEqual({kind: "links", links: [fetched]});
  expect(dp.state.jobs[0].body.resource_addresses).toBeUndefined();
  expect(dp.state.refusedNaming).toBe(0);
});

test("1.0.17 F: DownloadPulse rolled back to one that does not take it: read again, the download goes once, its link alone", async () => {
  dp.state.resourceNaming = true;
  await connect("Send them to DownloadPulse", {secure: true});
  // Closed, so no appearance refresh reads the session meanwhile: only the send does.
  await popup.close();
  const kept = () => worker.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
    .find(([key]) => key.startsWith("capabilities@"))?.[1]?.resourceNaming ?? null);
  expect(await kept()).toBe(true);
  // Rolled back (1.0.16): it no longer says it takes it, and refuses it as an unknown field.
  dp.state.resourceNaming = false;
  const reads = dp.state.sessionAuth.length;
  await download("released");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  const fetched = `${site.base}/dl/4c4cb977-3e5e-4e22-b9e4-4e230440fcd8?sig=signed-capability`;
  expect(dp.state.jobs[0].body.source).toEqual({kind: "links", links: [fetched]});
  expect(dp.state.jobs[0].body.resource_addresses).toBeUndefined();
  // Refused once with it, read again once, sent once without it: one job, never a second.
  expect(dp.state.refusedNaming).toBe(1);
  expect(dp.state.sessionAuth.length).toBe(reads + 1);
  // The same send, under the same key; and that key answers this job, so it is forgotten once the job settles.
  expect(dp.state.refusedKeys).toEqual([dp.state.jobs[0].body.idempotency_key]);
  await expect.poll(() => worker.evaluate(async () => Object.values((await chrome.storage.session.get("sendKeys")).sendKeys ?? {})
    .map((entry) => entry.job)), {timeout: 5_000}).toEqual(["job_1"]);
  expect(await kept()).toBe(false);
  // Handed off as ever: the browser's copy is held until DownloadPulse has it.
  const asked = `${site.base}/releases/download/v0.7.5/vodka-v0.7.5-linux-amd.tar.gz`;
  await expect.poll(async () => (await browserDownloads()).find((item) => item.url === asked)?.paused,
    {timeout: 10_000}).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  expect(dp.state.jobs).toHaveLength(1);
});

test("a download another site's page started goes without the site's SameSite=Strict cookies (1.0.8, WS-A5)", async () => {
  await connect("Send them to DownloadPulse", {secure: true});
  await context.addCookies([
    {name: "STRICT", value: "strict-una", domain: "127.0.0.1", path: "/", sameSite: "Strict"},
    {name: "LAX", value: "lax-una", domain: "127.0.0.1", path: "/", sameSite: "Lax"},
  ]);
  // The page is on localhost, the file on 127.0.0.1: two sites. The browser's own request would
  // carry the Lax cookie and not the Strict one, and so does DownloadPulse's.
  await download("big-127", site.base.replace("127.0.0.1", "localhost"));
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  const {body} = dp.state.jobs[0];
  expect(body.source).toEqual({kind: "links", links: [`${site.base}/dl/big.bin`]});
  expect(body.cookies.map((cookie) => [cookie.name, cookie.value])).toEqual([["LAX", "lax-una"]]);
});

test("a download its own site's page started goes with every cookie, Strict too (1.0.8, WS-A5)", async () => {
  await connect("Send them to DownloadPulse", {secure: true});
  await context.addCookies([
    {name: "STRICT", value: "strict-una", domain: "127.0.0.1", path: "/", sameSite: "Strict"},
    {name: "LAX", value: "lax-una", domain: "127.0.0.1", path: "/", sameSite: "Lax"},
  ]);
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.jobs[0].body.cookies.map((cookie) => cookie.name).sort()).toEqual(["LAX", "STRICT"]);
});

test("\"Send my sign-in\" off: a download goes without it, and the browser's copy is never cancelled (1.0.4)", async () => {
  await connect("Send them to DownloadPulse", {secure: true});
  // Switched off in Settings (stored as the popup's switch stores it, as surfaces.spec.mjs does).
  await worker.evaluate(async () => {
    const {settings} = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({settings: {...(settings ?? {}), videoCookies: false}});
  });
  await context.addCookies([{name: "SESSION", value: "signed-in-as-una", domain: "127.0.0.1", path: "/"}]);
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  // The switch covers browser downloads as it does videos: no cookie goes.
  expect(dp.state.jobs[0].body.cookies ?? []).toEqual([]);
  // A sign-in existed but did not go: DownloadPulse may get a sign-in page, so the browser's own
  // copy is neither held nor cancelled -- not even when DownloadPulse says it is done.
  expect(Object.keys(await held())).toHaveLength(0);
  dp.setJob("job_1", {phase: "completed", reason: null, actionability: "none"});
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
});

test("accepted, then failed in DownloadPulse: the browser carries on with its own copy", async () => {
  await connect("Send them to DownloadPulse");
  await download("big");
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 15_000}).toBe(true);
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  dp.setJob("job_1", {phase: "failed", reason: "source_failed", actionability: "operator"});
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
});

test("failed before its answer arrived: the browser still carries on with its own copy", async () => {
  await connect("Send them to DownloadPulse");
  dp.state.settleAs = {phase: "failed", reason: "source_failed", actionability: "operator"};
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
});

test("removed here, the browser's held copy goes too", async () => {
  await connect("Send them to DownloadPulse");
  await download("big");
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 15_000}).toBe(true);
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  dp.setJob("job_1", {phase: "withdrawn", reason: "withdrawn_by_client", actionability: "none"});
  await expect.poll(async () => (await bigInBrowser()) === undefined, {timeout: 15_000}).toBe(true);
});

test("the disclosure no longer agreed to while held: the browser carries on", async () => {
  await connect("Send them to DownloadPulse");
  await download("big");
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 15_000}).toBe(true);
  await worker.evaluate(() => chrome.storage.local.remove("consent"));
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
  // The job was never settled in DownloadPulse: nothing more happens to the browser's copy.
  dp.setJob("job_1", {phase: "completed", reason: null, actionability: "none"});
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await bigInBrowser())?.state).toBe("complete");
});

test("small files and listed file types stay in the browser", async () => {
  await connect("Send them to DownloadPulse");
  await popup.getByRole("button", {name: "Settings"}).click();
  await popup.locator("[data-capture-types]").fill("PDF, .exe");
  await popup.locator("[data-capture-types]").press("Tab");
  await expect(popup.locator("[data-capture-types]")).toHaveValue("exe, pdf");
  await download("small");   // 64 KiB, under the 10 MB default
  await download("pdf");
  await expect.poll(async () => (await browserDownloads()).filter((item) => item.state === "complete").length,
    {timeout: 15_000}).toBe(2);
  expect(dp.state.jobs).toHaveLength(0);
});

test("refused by DownloadPulse, the browser keeps downloading it @ci", async () => {
  await connect("Send them to DownloadPulse");
  dp.state.refuse = "source_refused";
  await download("big");
  await expect.poll(async () => (await browserDownloads()).find((item) => item.url.endsWith("/dl/big.bin"))?.state,
    {timeout: 30_000}).toBe("complete");
  expect(dp.state.jobs).toHaveLength(0);
});

test("refused with its sign-in and page: what DownloadPulse takes is read again with the next send", async () => {
  // What this fake DownloadPulse says it takes, as the kept record holds it (shared/connection.ts
  // Capabilities): sign-in and page, and not the Choose How to Add question or live figures.
  // Secured (AC-01): the sign-in goes to DownloadPulse on this computer only over that, and it is kept so.
  const KEPT = {videoCookies: true, referrer: true, submissionIntent: false, telemetry: false, input: false, queueOrder: false, resourceNaming: false,
    trust: true, secured: true};
  await connect("Send them to DownloadPulse", {secure: true});
  // Closed, so no appearance refresh reads the session meanwhile: only sends do.
  await popup.close();
  const kept = () => worker.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
    .find(([key]) => key.startsWith("capabilities@"))?.[1] ?? null);
  expect(await kept()).toEqual(KEPT);
  dp.state.refuse = "source_refused";
  await download("big");
  await expect.poll(kept, {timeout: 15_000}).toBe(null);
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
  dp.state.refuse = null;
  const reads = dp.state.sessionAuth.length;
  await download("pdf");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.sessionAuth.length).toBe(reads + 1);
  expect(await kept()).toEqual(KEPT);
});

test("'Not now' leaves downloads in the browser; the switch turns it on later", async () => {
  await connect("Not now");
  await expect(popup.getByTestId("capture-main")).not.toBeChecked();
  await download("big");
  await expect.poll(async () => (await browserDownloads()).find((item) => item.url.endsWith("/dl/big.bin"))?.state,
    {timeout: 30_000}).toBe("complete");
  expect(dp.state.jobs).toHaveLength(0);
  // Turned on from the popup's own switch: the next download goes to DownloadPulse.
  await popup.getByTestId("capture-main").check();
  await expect(popup.getByTestId("capture-main")).toBeChecked();
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
});

test("disconnected while held: the browser carries on with its own copy, never erased", async () => {
  await connect("Send them to DownloadPulse");
  await download("big");
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 15_000}).toBe(true);
  await popup.getByRole("button", {name: "Settings"}).click();
  await popup.getByRole("button", {name: "Disconnect"}).click();
  // 1.0.8 (WS-X1): confirmed in the dialog.
  await popup.getByTestId("dialog-confirm").click();
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
});

test("what DownloadPulse takes is read once, not on every download held while it is sent", async () => {
  await connect("Send them to DownloadPulse");
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  const reads = dp.state.sessionAuth.length;
  await download("pdf");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(2);
  // The second download's sign-in and page still go: the capabilities were read once, and kept.
  expect(dp.state.jobs[1].body.referrer).toBe(`${site.base}/downloads`);
  expect(dp.state.sessionAuth.length).toBe(reads);
});

/** What this browser keeps about its held downloads (PRIVACY.md), keyed by the browser's download id. */
const held = () => worker.evaluate(async () => (await chrome.storage.local.get("heldDownloads")).heldDownloads ?? {});

test("disconnected while held: the held list is cleared too", async () => {
  await connect("Send them to DownloadPulse");
  await download("big");
  await expect.poll(async () => Object.keys(await held()).length, {timeout: 15_000}).toBe(1);
  await popup.getByRole("button", {name: "Settings"}).click();
  await popup.getByRole("button", {name: "Disconnect"}).click();
  // 1.0.8 (WS-X1): confirmed in the dialog.
  await popup.getByTestId("dialog-confirm").click();
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
  expect(await held()).toEqual({});
});

test("turned off while held: the browser carries on with its own copy, and the held list is cleared", async () => {
  await connect("Send them to DownloadPulse");
  await download("big");
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 15_000}).toBe(true);
  await expect.poll(async () => Object.keys(await held()).length, {timeout: 15_000}).toBe(1);
  await popup.getByTestId("capture-main").uncheck();
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
  expect(await held()).toEqual({});
});

test("the permission taken back while held: nothing can resume it here, so the held list is cleared", async () => {
  await connect("Send them to DownloadPulse");
  await download("big");
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 15_000}).toBe(true);
  await expect.poll(async () => Object.keys(await held()).length, {timeout: 15_000}).toBe(1);
  // This copy holds "downloads" as a required permission (see the header), which cannot be
  // taken back: the background is told it is gone the way the browser would say so.
  await worker.evaluate(async () => {
    chrome.permissions.contains = async () => false;
    const {settings} = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({settings: {...settings, capture: false}});
  });
  await expect.poll(held, {timeout: 15_000}).toEqual({});
  // Left as it was in the browser's list (never erased), for the person to resume.
  expect((await bigInBrowser())?.paused).toBe(true);
});

test("a held job fallen out of the monitor's newest 100: its outcome unknown, the browser carries on", async () => {
  await connect("Send them to DownloadPulse");
  await download("big");
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 15_000}).toBe(true);
  // Listed once in the cache, at its cursor.
  await expect.poll(async () => Object.values(await held())[0]?.seen, {timeout: 15_000}).toBeGreaterThan(0);
  // A hundred later changes push it out of the cache (it keeps the newest 100).
  await worker.evaluate(async () => {
    const [entry] = Object.values((await chrome.storage.local.get("heldDownloads")).heldDownloads);
    const key = `jobs@${entry.server}`;
    const jobs = Object.fromEntries(Array.from({length: 100}, (_, i) => [`other_${i}`, {
      id: `other_${i}`, cursor: entry.seen + 1000 + i, submitted_at: null, display_name: `other ${i}`, source: {},
      phase: "completed", reason: null, actionability: "none", paused_by: null, progress: null, estimate: null}]));
    await chrome.storage.session.set({[key]: jobs});
  });
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
  expect(await held()).toEqual({});
});

test("a held job while the cache is empty (as after a restart) is waited for, not resumed", async () => {
  await connect("Send them to DownloadPulse");
  // Closed: no popup keeps the monitor polling, and the cache is emptied as after a restart.
  await popup.close();
  await download("big");
  await expect.poll(async () => Object.keys(await held()).length, {timeout: 15_000}).toBe(1);
  await worker.evaluate(async () => {
    const keys = Object.keys(await chrome.storage.session.get(null)).filter((key) => key.startsWith("jobs@"));
    await chrome.storage.session.remove(keys);
  });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await bigInBrowser())?.paused).toBe(true);
  expect(Object.keys(await held())).toHaveLength(1);
});

test("1.0.4: a download of a size the browser does not know stays in the browser, unless every size goes", async () => {
  await connect("Send them to DownloadPulse");
  await download("unsized");   // sent without its length: it may be a small file
  await expect.poll(async () => (await browserDownloads()).find((item) => item.url.endsWith("/dl/unsized.bin"))?.state,
    {timeout: 30_000}).toBe("complete");
  expect(dp.state.jobs).toHaveLength(0);
  // A minimum of 0 (stored as the popup's field stores it): every size goes, a size not known too.
  await worker.evaluate(async () => {
    const {settings} = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({settings: {...settings, captureMinMB: 0}});
  });
  await download("unsized");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.jobs[0].body.source.links).toEqual([`${site.base}/dl/unsized.bin`]);
});

/** The toasts the background says, recorded as it sends them to a tab. */
const recordToasts = () => worker.evaluate(() => {
  globalThis.toasts = [];
  const send = chrome.tabs.sendMessage.bind(chrome.tabs);
  chrome.tabs.sendMessage = (tab, value, options) => {
    if (value?.type === "dp-toast") globalThis.toasts.push(value.text);
    return send(tab, value, options);
  };
});
const toasts = () => worker.evaluate(() => globalThis.toasts);
const NO_PROGRESS = "DownloadPulse made no progress with that download for a while, so the browser carried on with it.";

/**
 * The held downloads' 10-minute limit, passed: their clocks set 11 minutes back (as a held
 * download waiting that long would have them), and the background woken as its alarm would.
 */
const pastTheLimit = () => worker.evaluate(async () => {
  const {heldDownloads} = await chrome.storage.local.get("heldDownloads");
  for (const entry of Object.values(heldDownloads)) entry.progressAt -= 11 * 60_000;
  await chrome.storage.local.set({heldDownloads});
  await chrome.alarms.create("dp-held", {when: Date.now()});
});

test("1.0.4: a held job never listed by DownloadPulse: after the limit the browser carries on, and says so", async () => {
  await connect("Send them to DownloadPulse");
  await recordToasts();
  dp.state.unlisted = true;
  await download("big");
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 15_000}).toBe(true);
  await expect.poll(async () => Object.keys(await held()).length, {timeout: 15_000}).toBe(1);
  // Within the limit it waits.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await bigInBrowser())?.paused).toBe(true);
  await pastTheLimit();
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
  expect(await held()).toEqual({});
  expect(await toasts()).toContain(NO_PROGRESS);
});

test("1.0.4: a held job still queued in DownloadPulse after the limit: the browser carries on, and says so", async () => {
  await connect("Send them to DownloadPulse");
  await recordToasts();
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  dp.setJob("job_1", {phase: "queued", reason: "queued", actionability: "wait"});
  await expect.poll(async () => Object.values(await held())[0]?.seen, {timeout: 15_000}).toBeGreaterThan(0);
  expect((await bigInBrowser())?.paused).toBe(true);
  await pastTheLimit();
  await expect.poll(async () => (await bigInBrowser())?.state, {timeout: 30_000}).toBe("complete");
  expect(await held()).toEqual({});
  expect(await toasts()).toContain(NO_PROGRESS);
});

test("1.0.4: a held job paused in DownloadPulse stays held past the limit, and is still dropped once completed", async () => {
  await connect("Send them to DownloadPulse");
  await recordToasts();
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  // Paused (as DownloadPulse projects it: phase "processing", reason "paused"), by the person here.
  dp.setJob("job_1", {phase: "processing", reason: "paused", actionability: "wait", paused_by: "client"});
  await expect.poll(async () => Object.values(await held())[0]?.seen, {timeout: 15_000}).toBeGreaterThan(0);
  await pastTheLimit();
  // Its clock starts again (seen paused): it stays paused in DownloadPulse, never handed back.
  await expect.poll(async () => Date.now() - Object.values(await held())[0]?.progressAt, {timeout: 15_000})
    .toBeLessThan(60_000);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await bigInBrowser())?.paused).toBe(true);
  expect(Object.keys(await held())).toHaveLength(1);
  expect(await toasts()).not.toContain(NO_PROGRESS);
  dp.setJob("job_1", {phase: "completed", reason: "completed", actionability: "none", paused_by: null});
  await expect.poll(async () => (await bigInBrowser()) === undefined, {timeout: 15_000}).toBe(true);
});

test("1.0.4: a held job paused in DownloadPulse stays held past the limit while DownloadPulse cannot be reached", async () => {
  await connect("Send them to DownloadPulse");
  await recordToasts();
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  dp.setJob("job_1", {phase: "processing", reason: "paused", actionability: "wait", paused_by: "client"});
  await expect.poll(async () => Object.values(await held())[0]?.seen, {timeout: 15_000}).toBeGreaterThan(0);
  // DownloadPulse down: the monitor's next listing fails, and says so.
  dp.state.down = true;
  await expect.poll(() => worker.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
    .find(([key]) => key.startsWith("reach@"))?.[1]?.ok), {timeout: 15_000}).toBe(false);
  await pastTheLimit();
  // Last seen paused in this session: its clock starts again, and it stays paused, held.
  await expect.poll(async () => Date.now() - Object.values(await held())[0]?.progressAt, {timeout: 15_000})
    .toBeLessThan(60_000);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await bigInBrowser())?.paused).toBe(true);
  expect(Object.keys(await held())).toHaveLength(1);
  expect(await toasts()).not.toContain(NO_PROGRESS);
});

test("1.0.4: a held job DownloadPulse is downloading is never cut off by the limit", async () => {
  await connect("Send them to DownloadPulse");
  await recordToasts();
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  dp.setJob("job_1", {phase: "processing", reason: "downloading", actionability: "wait"});
  await expect.poll(async () => Object.values(await held())[0]?.seen, {timeout: 15_000}).toBeGreaterThan(0);
  await pastTheLimit();
  // Its clock starts again (seen downloading), and it stays held.
  await expect.poll(async () => Date.now() - Object.values(await held())[0]?.progressAt, {timeout: 15_000})
    .toBeLessThan(60_000);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await bigInBrowser())?.paused).toBe(true);
  expect(Object.keys(await held())).toHaveLength(1);
  expect(await toasts()).not.toContain(NO_PROGRESS);
  // And still settled as before once DownloadPulse has it.
  dp.setJob("job_1", {phase: "completed", reason: "completed", actionability: "none"});
  await expect.poll(async () => (await bigInBrowser()) === undefined, {timeout: 15_000}).toBe(true);
});

test("1.0.4: after a restart longer than the limit, a held download's clock starts again, not resumed", async () => {
  await connect("Send them to DownloadPulse");
  await recordToasts();
  await download("big");
  await expect.poll(async () => Object.keys(await held()).length, {timeout: 15_000}).toBe(1);
  await expect.poll(async () => (await bigInBrowser())?.paused, {timeout: 15_000}).toBe(true);
  // As after a restart longer than the limit: the held clock is old, and the session's state is
  // gone (its job cache, reach, and that this session started the held clocks). Back to back, so
  // no settling pass runs between the two; the cache's removal itself wakes one, as does the alarm.
  await worker.evaluate(async () => {
    const {heldDownloads} = await chrome.storage.local.get("heldDownloads");
    for (const entry of Object.values(heldDownloads)) entry.progressAt -= 11 * 60_000;
    await chrome.storage.local.set({heldDownloads});
    await chrome.storage.session.remove(Object.keys(await chrome.storage.session.get(null))
      .filter((key) => key.startsWith("jobs@") || key.startsWith("reach@") || key === "heldClocksStarted"));
    await chrome.alarms.create("dp-held", {when: Date.now()});
  });
  // Its clock starts again instead (nothing is known yet of the job in this session).
  await expect.poll(async () => Date.now() - Object.values(await held())[0]?.progressAt, {timeout: 15_000})
    .toBeLessThan(60_000);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await bigInBrowser())?.paused).toBe(true);
  expect(Object.keys(await held())).toHaveLength(1);
  expect(await toasts()).not.toContain(NO_PROGRESS);
});
