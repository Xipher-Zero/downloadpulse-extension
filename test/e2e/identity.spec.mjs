// SPDX-License-Identifier: GPL-2.0-or-later
// 1.0.8 (WS-A4): the connection's identity. A DownloadPulse that proves it issued this browser's
// token (BROWSER_CLIENT.md 2c) is asked to before the token goes to it, and before every send
// carrying a sign-in; whatever else listens at its address afterwards gets neither. A
// DownloadPulse before 1.0.8 keeps working, but no sign-in goes to it on this computer. And the
// approval tab opens only on the server itself (EXT-3). Same port rule as onboarding.spec.mjs
// (local.mjs). Browser downloads (capture) are what carry a
// sign-in here, so the build is loaded with "downloads" granted, as in capture.spec.mjs.
import {test, expect, chromium} from "@playwright/test";
import {createHash} from "node:crypto";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {fakeSite} from "./fake-site.mjs";
import {approveConnection, compareAndApprove} from "./fake-trust.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const BUILT = resolve(process.env.DP_EXT_DIR || "dist/chromium");
const LOCAL = "http://127.0.0.1:8095";
const identityDigest = createHash("sha256").update("dp_fake-token").digest("hex");

test.beforeAll(requireLocalPortFree);

let dp, site, context, profile, extension, popup, worker;

async function grantedCopy() {
  const copy = await mkdtemp(join(tmpdir(), "dp-ext-identity-build-"));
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
  profile = await mkdtemp(join(tmpdir(), "dp-ext-identity-"));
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

/** Connect to the DownloadPulse on this computer, browser downloads sent to it. */
async function connect() {
  await popup.getByRole("button", {name: "Connect to DownloadPulse", exact: true}).click();
  await popup.getByRole("button", {name: "Agree and continue"}).click();
  await popup.getByRole("button", {name: "Connect", exact: true}).click();
  // A DownloadPulse that secures the connection (AC-01): compared and approved as a person does.
  await approveConnection(popup, dp, expect);
  await expect(popup.getByText("Send downloads to DownloadPulse?")).toBeVisible({timeout: 15_000});
  await popup.getByRole("button", {name: "Send them to DownloadPulse"}).click();
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
}

async function download(id) {
  const page = await context.newPage();
  await page.goto(`${site.base}/downloads`);
  await page.locator(`#${id}`).click();
  return page;
}

const signIn = () => context.addCookies([{name: "SESSION", value: "signed-in-as-una", domain: "127.0.0.1", path: "/"}]);
const reachOk = () => worker.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
  .find(([key]) => key.startsWith("reach@"))?.[1]?.ok);
/** Every request that carried the token or a sign-in. */
const carried = (server) => server.state.requests.filter((item) => item.authorization !== null || item.cookies > 0);

test("a DownloadPulse that proves itself gets the sign-in; an impostor at its address later gets no token and no sign-in @ci", async () => {
  // DownloadPulse on this computer gets a sign-in only over its secured connection (AC-01, D-T2): this one secures it.
  await start({secure: true});
  await connect();
  // Proven at pairing, and known to prove itself from then on (kept with the token, not in chrome.storage).
  expect(dp.state.identityChecks.length).toBeGreaterThanOrEqual(1);
  expect(dp.state.identityChecks[0]).toMatchObject({token_id: "tok-1", origin: LOCAL});
  expect(dp.state.identityChecks[0].nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(dp.state.identityChecks.every((check) => !("token" in check))).toBe(true);
  const kept = await popup.evaluate((server) => new Promise((done) => {
    const open = indexedDB.open("downloadpulse");
    open.onsuccess = () => {
      const read = open.result.transaction("secrets").objectStore("secrets").get(`identity@${server}`);
      read.onsuccess = () => done(read.result ?? null);
    };
  }), LOCAL);
  // The token's digest (DownloadPulse's own record of it) and its ID; never the token itself.
  expect(JSON.parse(kept)).toEqual({digest: identityDigest, tokenId: "tok-1"});
  const shown = await worker.evaluate(async () => JSON.stringify([await chrome.storage.local.get(null),
    await chrome.storage.session.get(null)]));
  expect(shown).not.toContain(identityDigest);
  // A sign-in goes with a check made just before it.
  await signIn();
  const before = dp.state.identityChecks.length;
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.jobs[0].body.cookies.map((cookie) => cookie.name)).toEqual(["SESSION"]);
  expect(dp.state.identityChecks.length).toBeGreaterThan(before);
  const submit = dp.state.requests.findLastIndex((item) => item.path === "/api/browser/v1/jobs" && item.method === "POST");
  // Sealed (AC-01): nothing beside the envelope, its cookies inside it.
  expect(dp.state.requests[submit]).toMatchObject({sent: ["sealed"], sealed: "jobs.submit", cookies: 1});
  // The check made just before it (identity v2, by the trust key), then the single-use nonce its seal names.
  expect(dp.state.requests.slice(0, submit).filter((item) => item.path !== "/api/browser/v1/jobs").slice(-2)
    .map((item) => item.path)).toEqual(["/api/browser/v1/identity", "/api/browser/v1/trust/nonce"]);
  expect(dp.state.trustRefusals).toEqual([]);

  // DownloadPulse stops; something else takes its address: first one that does not know the key,
  // then one with no identity route at all (as an older DownloadPulse would answer).
  const real = dp;
  // What it holds of this connection's trust (kept on the token's row: DownloadPulse restarted still holds it).
  const held = real.heldTrust();
  expect(held).not.toBeNull();
  await real.close();
  await expect.poll(reachOk, {timeout: 20_000}).toBe(false);
  for (const options of [{identityToken: "dp_not-the-key"}, {identity: false}]) {
    dp = await fakeDownloadPulse({port: LOCAL_PORT, ...options});
    await popup.reload();                    // the open popup lists the downloads: a request with the token
    await download("big");                   // a browser download, with its sign-in
    await expect.poll(() => dp.state.identityChecks.length, {timeout: 15_000}).toBeGreaterThanOrEqual(1);
    await popup.waitForTimeout(3000);
    expect(carried(dp)).toEqual([]);
    expect(dp.state.jobs).toEqual([]);
    // Nothing was forgotten: it is only unreachable, as it would be stopped.
    await expect(popup.getByTestId("account")).toHaveText("Una");
    await dp.close();
  }
  // DownloadPulse is back: it proves itself and everything goes on.
  dp = await fakeDownloadPulse({port: LOCAL_PORT, secure: true, trust: held});
  await popup.reload();
  await expect.poll(reachOk, {timeout: 20_000}).toBe(true);
  expect(carried(dp).length).toBeGreaterThan(0);
  expect(dp.state.identityChecks.length).toBeGreaterThan(0);
});

test("a DownloadPulse before 1.0.8 keeps working, but a sign-in never goes to it on this computer", async () => {
  await start({identity: false});
  await connect();
  await signIn();
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.jobs[0].body.source).toEqual({kind: "links", links: [`${site.base}/dl/big.bin`]});
  expect(dp.state.jobs[0].body.cookies ?? []).toEqual([]);
  expect(dp.state.requests.find((item) => item.path === "/api/browser/v1/jobs" && item.method === "POST")?.authorization)
    .toBe("Bearer dp_fake-token");
  // It said nothing of proving itself: it is never asked (an older one has no such route).
  expect(dp.state.identityChecks).toEqual([]);
});

test("DownloadPulse on this computer that proves itself but cannot secure the connection never gets a sign-in (D-T2)", async () => {
  // A DownloadPulse after 1.0.8 that takes links' cookies, with no secured connection (a server installation
  // answering on loopback, or an older desktop application): it proves its identity, and gets the download --
  // never the person's sign-in for it, and the popup says so.
  await start();
  await connect();
  await expect(popup.getByTestId("secure-withheld")).toBeVisible({timeout: 15_000});
  await expect(popup.getByTestId("secure-offer")).toBeHidden();
  await signIn();
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.identityChecks.length).toBeGreaterThan(0);
  expect(dp.state.jobs[0].body.source).toEqual({kind: "links", links: [`${site.base}/dl/big.bin`]});
  expect(dp.state.jobs[0].body.cookies ?? []).toEqual([]);
  expect(dp.state.requests.filter((item) => item.cookies > 0)).toEqual([]);
});

test("a connection made before it could be secured: Secure connection, compared and approved, then its sign-in goes sealed", async () => {
  // Paired with a DownloadPulse that could not secure it; then it can (updated): the same connection, secured in place.
  await start();
  await connect();
  await signIn();
  await download("big");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(1);
  expect(dp.state.jobs[0].body.cookies ?? []).toEqual([]);
  dp.state.secure = true;
  await popup.reload();
  const offer = popup.getByTestId("secure-offer");
  await expect(offer).toBeVisible({timeout: 15_000});
  await offer.getByRole("button", {name: "Secure connection"}).click();
  await compareAndApprove(popup, dp, expect);
  await expect.poll(() => dp.heldTrust() !== null, {timeout: 15_000}).toBe(true);
  // Secured: no longer offered, and the same connection (its token, its name) kept.
  await expect(offer).toBeHidden({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una");
  expect(dp.state.requests.filter((item) => item.path.startsWith("/api/browser/v1/pairings")
    && !["/api/browser/v1/pairings", "/api/browser/v1/pairings/poll"].includes(item.path))).toEqual([]);
  await download("pdf");
  await expect.poll(() => dp.state.jobs.length, {timeout: 15_000}).toBe(2);
  expect(dp.state.jobs[1].body.cookies.map((cookie) => cookie.name)).toEqual(["SESSION"]);
  expect(dp.state.requests.findLast((item) => item.method === "POST" && item.path === "/api/browser/v1/jobs"))
    .toMatchObject({sent: ["sealed"], sealed: "jobs.submit", cookies: 1});
  expect(dp.state.trustRefusals).toEqual([]);
});

for (const path of ["@evil.example/x", "//evil.example/x", "/\\evil.example/x", "https://evil.example/x"]) {
  test(`an approval page off the server (${path}) is never opened: the pairing fails`, async () => {
    await start({verificationPath: path});
    await popup.getByRole("button", {name: "Connect to DownloadPulse", exact: true}).click();
    await popup.getByRole("button", {name: "Agree and continue"}).click();
    await popup.getByRole("button", {name: "Connect", exact: true}).click();
    await expect.poll(() => worker.evaluate(async () => (await chrome.storage.session.get("pairing")).pairing),
      {timeout: 15_000}).toEqual({state: "failed", failure: "failed"});
    await expect(popup.getByTestId("failure")).toBeVisible();
    // No tab beyond the extension's own pages and the browser's initial blank one: no approval tab at all.
    expect(context.pages().map((page) => page.url())
      .filter((url) => !url.startsWith("chrome-extension://") && url !== "about:blank")).toEqual([]);
  });
}
