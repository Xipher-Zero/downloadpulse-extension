// SPDX-License-Identifier: GPL-2.0-or-later
// AC-01 connection recovery states as the popup shows them (E2E-R: G9 corrective review F-6, F-7;
// GATE2-DESIGN §18.11 "Connection recovery state", §18.12). Each connection here is made through the
// popup's own pairing -- a secured one compared and approved as a person does (fake-trust.mjs
// compareAndApprove) -- against the fake DownloadPulse's secure-channel contract. Nothing seeds trust
// into the extension. What reached DownloadPulse is read from the fake's request log.
//   - awaiting secure enrollment: the Secure connection offer (popupSecureOffer);
//   - trust lost: DownloadPulse answers the v1 proof and 409 browser.trust.lost (popupSecureLost),
//     nothing sensitive goes, Secure connection secures it again;
//   - can't be verified: identity 2 with a wrong proof at the connection's own epoch: red, Connect
//     again forgets it here without sending its token and starts a new secure pairing;
//   - unreachable, then removed in DownloadPulse (its 401);
//   - a connection never secured: an impostor failing the v1 proof gets no token, sign-in or job.
// Same port rule as identity.spec.mjs (local.mjs); built with "downloads" granted, as capture.spec.mjs.
import {test, expect, chromium} from "@playwright/test";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {fakeSite} from "./fake-site.mjs";
import {approveConnection, compareAndApprove} from "./fake-trust.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const BUILT = resolve(process.env.DP_EXT_DIR || "dist/chromium");
const LOCAL = "http://127.0.0.1:8095";
const JOBS = "/api/browser/v1/jobs";
const OFFER_TEXT = "Secure this connection so that sign-ins, cookies and links travel encrypted to DownloadPulse.";
const LOST_TEXT = "DownloadPulse no longer holds this connection's security (after a backup was restored there, for "
  + "example), so nothing that would be encrypted is sent to it: no downloads, link checks or sign-ins. Secure it again.";

test.beforeAll(requireLocalPortFree);

let dp, site, context, profile, extension, popup, worker;

async function grantedCopy() {
  const copy = await mkdtemp(join(tmpdir(), "dp-ext-recovery-build-"));
  await cp(BUILT, copy, {recursive: true});
  const manifest = JSON.parse(await readFile(join(copy, "manifest.json"), "utf8"));
  manifest.permissions = [...manifest.permissions, "downloads"];
  delete manifest.optional_permissions;
  await writeFile(join(copy, "manifest.json"), JSON.stringify(manifest));
  return copy;
}

async function start(options = {}) {
  dp = await fakeDownloadPulse({port: LOCAL_PORT, ...options});
  site = await fakeSite();
  profile = await mkdtemp(join(tmpdir(), "dp-ext-recovery-"));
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

const signIn = () => context.addCookies([{name: "SESSION", value: "signed-in-as-una", domain: "127.0.0.1", path: "/"}]);
const lastReach = () => worker.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
  .find(([key]) => key.startsWith("reach@"))?.[1] ?? null);
const reachOk = async () => (await lastReach())?.ok;
const connectionsKept = () => worker.evaluate(async () =>
  Object.keys((await chrome.storage.local.get("connections")).connections ?? {}));
/** Every request that carried the token or a sign-in. */
const carried = (requests) => requests.filter((item) => item.authorization !== null || item.cookies > 0);
/** Every request that is a sensitive dispatch: a job, a links check, a sign-in answer, or a sealed request's nonce. */
const sensitive = (requests) => requests.filter((item) => (item.path === JOBS && item.method === "POST")
  || item.path === "/api/browser/v1/links/intent" || item.path === "/api/browser/v1/trust/nonce"
  || /^\/api\/browser\/v1\/jobs\/[^/]+\/input$/.test(item.path) || item.cookies > 0);

/** DownloadPulse stops, and is seen to be gone (its proofs forgotten), before ``next`` answers at its address. */
async function restartAs(options) {
  await dp.close();
  await expect.poll(reachOk, {timeout: 20_000}).toBe(false);
  dp = await fakeDownloadPulse({port: LOCAL_PORT, ...options});
  await popup.reload();
}

/** A download with its sign-in now; the check it makes first (a fresh identity proof) is awaited. */
async function downloadSignedIn(id) {
  await signIn();
  const checks = dp.state.identityChecks.length;
  await download(id);
  await expect.poll(() => dp.state.identityChecks.length, {timeout: 15_000}).toBeGreaterThan(checks);
  await popup.waitForTimeout(3000);
}

test("awaiting secure enrollment is offered Secure connection; trust lost there says so, sends nothing sensitive, and is secured again", async () => {
  test.setTimeout(90_000);
  // Paired while DownloadPulse could not secure connections; then it can: awaiting secure enrollment.
  await start();
  const reach = popup.getByTestId("reach");
  const offer = popup.getByTestId("secure-offer");
  const offerText = popup.getByTestId("secure-offer-text");
  const secureButton = offer.getByRole("button", {name: "Secure connection"});
  await connect();
  await expect(popup.getByTestId("secure-withheld")).toBeVisible({timeout: 15_000});
  dp.state.secure = true;
  await popup.reload();
  await expect(offer).toBeVisible({timeout: 15_000});
  await expect(offerText).toHaveText(OFFER_TEXT);
  await expect(secureButton).toBeVisible();
  await expect(reach).toHaveAttribute("data-reach", "ok");
  await expect(popup.getByTestId("trust-invalid")).toBeHidden();
  await expect(popup.getByTestId("secure-withheld")).toBeHidden();
  // Secured through the real upgrade: compared and approved.
  await secureButton.click();
  await compareAndApprove(popup, dp, expect);
  await expect.poll(() => dp.heldTrust() !== null, {timeout: 15_000}).toBe(true);
  await expect(offer).toBeHidden({timeout: 15_000});
  const held = dp.heldTrust();

  // DownloadPulse restarts from a restored backup: it keeps the epoch, not the key (B2). It proves itself
  // the v1 way only, and refuses every secured route with 409 browser.trust.lost.
  await restartAs({secure: true, trust: held, trustLost: true});
  await expect(offer).toBeVisible({timeout: 20_000});
  await expect(offerText).toHaveText(LOST_TEXT);
  await expect(secureButton).toBeVisible();
  // DownloadPulse answers (F-4: the status stays Connected; the notice says what is withheld).
  await expect(reach).toHaveAttribute("data-reach", "ok");
  await expect(popup.getByTestId("trust-invalid")).toBeHidden();
  expect(await lastReach()).toMatchObject({ok: true, lost: true});
  // The lost state is the fake's v1 answer: it holds no trust it can prove, and never answered v2.
  expect(dp.heldTrust()).toBeNull();
  expect(dp.state.lostTrust.has(held.tokenId)).toBe(true);
  // A download with its sign-in: the fresh check runs, and then nothing sensitive goes -- no job, no
  // nonce, no links check, no sign-in, sealed or not. Not even a refused attempt.
  const mark = dp.state.requests.length;
  await downloadSignedIn("big");
  expect(sensitive(dp.state.requests.slice(mark))).toEqual([]);
  expect(dp.state.jobs).toEqual([]);
  expect(dp.state.trustRefusals).toEqual([]);
  await expect(offer).toBeVisible();

  // Secured again: the same connection, a new epoch, the offer gone; its sign-in goes sealed.
  await secureButton.click();
  await compareAndApprove(popup, dp, expect);
  await expect.poll(() => dp.heldTrust()?.epoch ?? null, {timeout: 15_000}).not.toBeNull();
  expect(dp.heldTrust().epoch).not.toBe(held.epoch);
  expect(dp.state.lostTrust.size).toBe(0);
  await expect(offer).toBeHidden({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una");
  await expect.poll(async () => (await lastReach())?.lost, {timeout: 15_000}).toBe(false);
  await download("pdf");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.jobs[0].body.cookies.map((cookie) => cookie.name)).toEqual(["SESSION"]);
  expect(dp.state.requests.findLast((item) => item.method === "POST" && item.path === JOBS))
    .toMatchObject({sent: ["sealed"], sealed: "jobs.submit", cookies: 1});
  expect(dp.state.trustRefusals).toEqual([]);
});

test("a secured connection that can't be verified is red; Connect again forgets it here without sending its token and pairs anew", async () => {
  test.setTimeout(90_000);
  await start({secure: true});
  const reach = popup.getByTestId("reach");
  const notice = popup.getByTestId("trust-invalid");
  const again = notice.getByRole("button", {name: "Connect again"});
  await connect();
  const held = dp.heldTrust();
  expect(held).not.toBeNull();
  await expect(reach).toHaveAttribute("data-reach", "ok", {timeout: 15_000});

  // Something answers at its address as a secured DownloadPulse, at this connection's own epoch, with a
  // proof that is not this trust key's.
  await restartAs({secure: true, trust: held, forgeIdentity: held.epoch});
  await expect(reach).toHaveAttribute("data-reach", "trust", {timeout: 20_000});
  await expect(popup.getByTestId("reach-text")).toHaveText("Secure connection can't be verified");
  await expect(notice).toBeVisible();
  await expect(again).toBeVisible();
  await expect(popup.getByTestId("secure-offer")).toBeHidden();
  await expect(popup.getByTestId("secure-withheld")).toBeHidden();
  expect(await lastReach()).toMatchObject({ok: false, trust: true});
  // Its answers were identity 2 at that epoch (the fake's record), and the extension sends it nothing:
  // from here on no request carries the token or a sign-in, and nothing sensitive goes.
  const mark = dp.state.requests.length;
  await downloadSignedIn("big");
  expect(carried(dp.state.requests.slice(mark))).toEqual([]);
  expect(sensitive(dp.state.requests.slice(mark))).toEqual([]);
  expect(dp.state.jobs).toEqual([]);
  await expect(reach).toHaveAttribute("data-reach", "trust");

  // Connect again: forgotten here, its token sent nowhere (no DELETE /session, nothing with a credential),
  // and a new secure pairing (with ``enroll``) starts at once.
  const before = dp.state.requests.length;
  await again.click();
  await expect.poll(() => dp.windowPending().length, {timeout: 15_000}).toBe(1);
  expect(await connectionsKept()).toEqual([]);
  const since = dp.state.requests.slice(before);
  expect(since.filter((item) => item.authorization !== null)).toEqual([]);
  expect(since.filter((item) => item.method === "DELETE")).toEqual([]);
  expect(dp.state.disconnects ?? 0).toBe(0);
  expect(since.find((item) => item.method === "POST" && item.path === "/api/browser/v1/pairings")?.sent).toContain("enroll");
  expect(dp.windowPending()[0].kind).toBe("pairing");

  // Compared and approved: a new connection at a new epoch, verified, and its sign-in goes sealed.
  await compareAndApprove(popup, dp, expect);
  await settled();
  expect(dp.heldTrust().epoch).not.toBe(held.epoch);
  await expect(reach).toHaveAttribute("data-reach", "ok", {timeout: 20_000});
  await expect(notice).toBeHidden();
  expect(await connectionsKept()).toEqual([LOCAL]);
  await download("pdf");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.jobs[0].body.cookies.map((cookie) => cookie.name)).toEqual(["SESSION"]);
  expect(dp.state.requests.findLast((item) => item.method === "POST" && item.path === JOBS))
    .toMatchObject({sent: ["sealed"], sealed: "jobs.submit", cookies: 1});
  expect(dp.state.trustRefusals).toEqual([]);
});

test("a secured connection whose DownloadPulse is unreachable says so and comes back; removed there, it is told so and forgotten", async () => {
  test.setTimeout(90_000);
  await start({secure: true});
  const reach = popup.getByTestId("reach");
  await connect();
  const held = dp.heldTrust();
  await expect(reach).toHaveAttribute("data-reach", "ok", {timeout: 15_000});
  // Stopped: unreachable, never "can't be verified", and the connection is kept.
  await dp.close();
  await popup.reload();
  await expect(reach).toHaveAttribute("data-reach", "unreachable", {timeout: 20_000});
  await expect(popup.getByTestId("reach-text")).toHaveText("Can't reach DownloadPulse");
  await expect(popup.getByTestId("trust-invalid")).toBeHidden();
  await expect(popup.getByTestId("secure-offer")).toBeHidden();
  await expect(popup.getByTestId("account")).toHaveText("Una");
  expect(await lastReach()).toMatchObject({ok: false, trust: false});
  expect(await connectionsKept()).toEqual([LOCAL]);
  // Back, holding the same trust: connected again with nothing to do.
  dp = await fakeDownloadPulse({port: LOCAL_PORT, secure: true, trust: held});
  await popup.reload();
  await expect(reach).toHaveAttribute("data-reach", "ok", {timeout: 20_000});
  await expect(popup.getByTestId("secure-offer")).toBeHidden();
  // Removed under My Account › Connected browsers: DownloadPulse's own 401 -- told so, and forgotten here.
  dp.state.revoked = true;
  await popup.reload();
  await expect(popup.getByTestId("failure")).toHaveText("This browser was disconnected in DownloadPulse.", {timeout: 15_000});
  await expect.poll(connectionsKept, {timeout: 15_000}).toEqual([]);
});

test("a connection never secured: an impostor failing the v1 proof gets no token, sign-in or job, and the real DownloadPulse is used again", async () => {
  test.setTimeout(90_000);
  // DownloadPulse that proves itself (identity v1) but does not secure the connection.
  await start();
  const reach = popup.getByTestId("reach");
  await connect();
  expect(dp.heldTrust()).toBeNull();
  expect(dp.state.identityChecks.length).toBeGreaterThan(0);
  await expect(popup.getByTestId("secure-withheld")).toBeVisible({timeout: 15_000});
  // It stops; an impostor takes its address: one that answers the identity check (v1) without knowing
  // the key, and would take jobs and cookies.
  await restartAs({identityToken: "dp_not-the-key"});
  await expect.poll(() => dp.state.identityChecks.length, {timeout: 15_000}).toBeGreaterThanOrEqual(1);
  await downloadSignedIn("big");
  // Checked from what reached it: only credential-free identity checks -- never the token, a sign-in, a job.
  expect(carried(dp.state.requests)).toEqual([]);
  expect(sensitive(dp.state.requests)).toEqual([]);
  expect(dp.state.jobs).toEqual([]);
  expect(dp.state.identityChecks.every((check) => check.token_id === "tok-1" && !("token" in check))).toBe(true);
  // As the product names it (server.ts challenge, never-secured branch): a failed v1 proof is
  // "unreachable" -- not "can't be verified" (an identity-2 answer), and nothing is forgotten.
  await expect(reach).toHaveAttribute("data-reach", "unreachable", {timeout: 15_000});
  await expect(popup.getByTestId("trust-invalid")).toBeHidden();
  expect(await lastReach()).toMatchObject({ok: false, trust: false});
  await expect(popup.getByTestId("account")).toHaveText("Una");
  expect(await connectionsKept()).toEqual([LOCAL]);
  // The real DownloadPulse is back: it proves itself, and the next download goes to it (no cookie: D-T2).
  await dp.close();
  dp = await fakeDownloadPulse({port: LOCAL_PORT});
  await popup.reload();
  await expect.poll(reachOk, {timeout: 20_000}).toBe(true);
  await expect(reach).toHaveAttribute("data-reach", "ok", {timeout: 15_000});
  await download("pdf");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.jobs[0].body.cookies ?? []).toEqual([]);
  expect(dp.state.requests.find((item) => item.path === JOBS && item.method === "POST")?.authorization)
    .toBe("Bearer dp_fake-token");
});
