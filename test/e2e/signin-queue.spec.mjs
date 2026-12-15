// SPDX-License-Identifier: GPL-2.0-or-later
// 1.0.16 WS2: a download sent from this browser that DownloadPulse holds at a sign-in (INPUT_REQUIRED) is
// answered here, in DownloadPulse's own small window (background/signin.ts, confirm/signin.html), within the
// browser API's boundaries -- its own job, the current question by id and generation, only where DownloadPulse
// says this browser may and only over a connection that may carry it; and this browser's own downloads are
// placed in DownloadPulse's queue by a grab handle, DownloadPulse's order the one shown.
import {test, expect, chromium} from "@playwright/test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {compareAndApprove} from "./fake-trust.mjs";
import {LOCAL_ARGS, LOCAL_PORT, requireLocalPortFree} from "./local.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");
// Test-only sentinels: never a real credential.
const USER = "provider-user-sentinel", SECRET = "provider-password-sentinel";

test.beforeAll(requireLocalPortFree);

let dp, context, profile, popup;

test.beforeEach(async () => {
  // DownloadPulse on this computer that secures the connection (AC-01): a sign-in is answered to it only
  // over that (D-T2, D-T8), so every test here connects as a person does -- the numbers compared, Codes
  // match, approved in DownloadPulse's window -- and "nothing sent" below is never merely an unsecured one.
  dp = await fakeDownloadPulse({port: LOCAL_PORT, secure: true});
  dp.state.input = true;
  dp.state.queueOrder = true;
  profile = await mkdtemp(join(tmpdir(), "dp-ext-signin-"));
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
  await compareAndApprove(popup, dp, expect);
  await popup.getByRole("button", {name: "Not now"}).click({timeout: 15_000});
  await expect(popup.getByTestId("account")).toHaveText("Una", {timeout: 15_000});
});

test.afterEach(async () => {
  await context.close();
  await rm(profile, {recursive: true, force: true});
  await dp.close();
});

async function add(link) {
  const before = dp.state.views.size;
  await popup.locator("#quick").fill(link);
  await popup.locator(".dp-quick").getByRole("button", {name: "Add", exact: true}).click();
  await expect.poll(() => dp.state.views.size, {timeout: 15_000}).toBe(before + 1);
}

const signInWindows = () => context.pages().filter((page) => page.url().includes("/confirm/signin.html"));

/**
 * A download sent from here, then held by DownloadPulse at a sign-in; its window, opened as the person
 * opens it -- the row's Sign in (it never opens by itself: AUDIT-1.0.16 R2-1).
 */
async function held(challenge = {}, options = {}) {
  await add("https://example.com/files/locked.zip");
  dp.awaitSignIn("job_1", challenge, options);
  const row = popup.locator('li.dp-job[data-job-id="job_1"]');
  await expect(row).toContainText("Waiting for you to sign in", {timeout: 15_000});
  const opened = context.waitForEvent("page", {predicate: (page) => page.url().includes("/confirm/signin.html"), timeout: 20_000});
  await row.getByRole("button", {name: "Sign in"}).click();
  const window = await opened;
  await window.waitForLoadState();
  return window;
}

/** Everything this browser keeps, as text: nothing of a sign-in may be in it. */
async function kept() {
  const [worker] = context.serviceWorkers();
  return await worker.evaluate(async () => JSON.stringify([await chrome.storage.local.get(null), await chrome.storage.session.get(null)]));
}

test("held at a sign-in: DP's Authentication Required, from the row's Sign in; a refused sign-in asks again; the accepted one closes it", async () => {
  dp.state.inputVerdict = "reject";
  const window = await held();
  await expect(window.getByRole("heading", {name: "Authentication Required"})).toBeVisible();
  // The download it is for, and the server that receives what is typed -- named as not DownloadPulse.
  await expect(window.getByTestId("download")).toHaveText("Download: locked.zip");
  await expect(window.getByTestId("authority")).toHaveText("Sign in to https://files.example.com");
  await expect(window.getByTestId("recipient-note")).toHaveText(
    "DownloadPulse uses the credentials you enter here to authenticate with the displayed server. Enter credentials for that server, not your DownloadPulse account.");
  await expect(window.getByText("Username", {exact: true})).toBeVisible();
  await expect(window.getByText("Password", {exact: true})).toBeVisible();
  // DP's modal: Cancel Transfer at the start, Close and Continue at the end; it starts on Close.
  await expect(window.getByRole("button", {name: "Close"})).toBeFocused();
  const go = window.getByRole("button", {name: "Continue"});
  await expect(go).toBeEnabled();            // armed once it has been in front a moment
  await go.click();
  await expect(window.getByTestId("error")).toHaveText("Username is required.");
  expect(dp.state.answers).toHaveLength(0);  // nothing sent while incomplete
  await window.getByTestId("username").fill(USER);
  await window.getByTestId("secret").fill("wrong-password-sentinel");
  await go.click();
  // Refused by the server it signs in to: asked again (the next generation), said, the username kept.
  await expect(window.getByTestId("error")).toHaveText("Authentication failed. Check your credentials and try again.", {timeout: 15_000});
  await expect(window.getByTestId("username")).toHaveValue(USER);
  expect(dp.state.answers[0]).toEqual({job: "job_1", challenge_id: "ch-1", generation: 1, method: "username_password",
    username: USER, password: "wrong-password-sentinel"});
  dp.state.inputVerdict = "accept";
  await window.getByTestId("secret").fill(SECRET);
  const closed = window.waitForEvent("close", {timeout: 15_000});
  await go.click();
  await closed;
  expect(dp.state.answers[1]).toMatchObject({challenge_id: "ch-1", generation: 2, password: SECRET});
  // Each answer travelled sealed to its question over the secured connection, nothing beside the envelope (AC-01 P4).
  expect(dp.state.requests.filter((item) => item.method === "POST" && item.path === "/api/browser/v1/jobs/job_1/input")
    .map((item) => [item.sent, item.sealed])).toEqual([[["sealed"], "jobs.input"], [["sealed"], "jobs.input"]]);
  expect(dp.state.trustRefusals).toEqual([]);
  await expect(popup.locator('li.dp-job[data-job-id="job_1"]')).not.toContainText("Waiting for you to sign in", {timeout: 15_000});
  // Nothing of the sign-in was kept anywhere in the browser.
  const everything = await kept();
  for (const secret of [USER, SECRET, "wrong-password-sentinel"]) expect(everything).not.toContain(secret);
});

test("Close only closes (the row's Sign in reopens it); Cancel Transfer withdraws the download", async () => {
  const window = await held();
  await window.getByRole("button", {name: "Close"}).click();
  await expect.poll(() => context.pages().filter((page) => page.url().includes("/confirm/signin.html")).length).toBe(0);
  expect(dp.state.challenges.has("job_1")).toBe(true);      // still waiting in DownloadPulse
  const row = popup.locator('li.dp-job[data-job-id="job_1"]');
  await expect(row).toContainText("Waiting for you to sign in", {timeout: 15_000});
  const reopened = context.waitForEvent("page", {predicate: (page) => page.url().includes("/confirm/signin.html")});
  await row.getByRole("button", {name: "Sign in"}).click();
  const again = await reopened;
  await again.waitForLoadState();
  const cancel = again.getByRole("button", {name: "Cancel Transfer"});
  await expect(cancel).toBeEnabled();
  const closed = again.waitForEvent("close", {timeout: 15_000});
  await cancel.click();
  await closed;
  expect(dp.state.views.get("job_1").phase).toBe("withdrawn");
  expect(dp.state.answers).toHaveLength(0);
});

test("answered only where DownloadPulse says it may be: a shared download's sign-in is answered in DownloadPulse, nothing sent", async () => {
  const window = await held({}, {decidable: false});
  await expect(window.getByTestId("elsewhere")).toHaveText("Sign in for this download in DownloadPulse.");
  await expect(window.getByRole("button", {name: "Continue"})).toBeHidden();
  await expect(window.getByTestId("username")).toBeHidden();
  // The transport half (HTTPS, or DownloadPulse on this computer proving itself now) is test/unit/signin.test.ts.
  expect(dp.state.answers).toHaveLength(0);
});

test("the server's identity is confirmed as DP asks it: its fingerprint, Verify & Continue, no fields", async () => {
  const window = await held({reason: "server_identity_required", methods: [{method: "server_identity", fields: []}],
    facts: [{name: "server_host", value: "sftp.example.com"}, {name: "server_identity_algorithm", value: "ed25519"},
      {name: "server_identity_fingerprint", value: "SHA256:fake-fingerprint-for-tests"}]});
  await expect(window.getByRole("heading", {name: "Verify Server Identity"})).toBeVisible();
  await expect(window.getByTestId("host")).toHaveText("sftp.example.com");
  await expect(window.getByTestId("algorithm")).toHaveText("ED25519 fingerprint");
  await expect(window.getByTestId("fingerprint")).toHaveText("SHA256:fake-fingerprint-for-tests");
  await expect(window.getByTestId("username")).toBeHidden();
  const closed = window.waitForEvent("close", {timeout: 15_000});
  await window.getByRole("button", {name: "Verify & Continue"}).click();
  await closed;
  expect(dp.state.answers).toEqual([{job: "job_1", challenge_id: "ch-1", generation: 1, method: "server_identity"}]);
});

const movable = () => popup.locator("li.dp-job--movable");
const shown = async () => (await movable().evaluateAll((rows) => rows.map((row) => row.dataset.jobId)));

test("queue: a grab handle on this browser's movable downloads; DownloadPulse's order is the one shown; a stale move is refused", async () => {
  for (const name of ["one", "two", "three"]) await add(`https://example.com/files/${name}.zip`);
  dp.state.queue = ["job_3", "job_1"];          // job_2 is not movable (shared, say): no handle
  await expect.poll(shown, {timeout: 15_000}).toEqual(["job_3", "job_1"]);
  await expect(popup.locator('li.dp-job[data-job-id="job_2"] .dp-job__handle')).toHaveCount(0);
  // Alt+Down moves it one place among the movable ones, announced.
  const handle = popup.locator('.dp-job__handle[data-job="job_3"]');
  await handle.focus();
  await popup.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => dp.state.queue).toEqual(["job_1", "job_3"]);
  expect(dp.state.moves.at(-1)).toEqual({order: ["job_1", "job_3"], expected: ["job_3", "job_1"]});
  await expect.poll(shown).toEqual(["job_1", "job_3"]);
  // Changed elsewhere: shown at the popup's next refresh.
  dp.state.queue = ["job_3", "job_1"];
  await expect.poll(shown, {timeout: 15_000}).toEqual(["job_3", "job_1"]);
  // A move from an order DownloadPulse no longer has is refused; nothing moves, and its order stays shown.
  dp.state.queueStale = true;
  const moves = dp.state.moves.length;
  await popup.locator('.dp-job__handle[data-job="job_3"]').focus();
  await popup.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => dp.state.moves.length).toBe(moves + 1);
  expect(dp.state.queue).toEqual(["job_3", "job_1"]);
  await expect.poll(shown).toEqual(["job_3", "job_1"]);
});

test("an older DownloadPulse: no grab handle, no Sign in button, nothing asked of routes it lacks", async () => {
  dp.state.input = false;
  dp.state.queueOrder = false;
  // The capabilities were read at pairing; this DownloadPulse says nothing of them.
  const [worker] = context.serviceWorkers();
  await worker.evaluate(async () => {
    const all = await chrome.storage.session.get(null);
    await chrome.storage.session.remove(Object.keys(all).filter((key) => key.endsWith("capabilities")));
  });
  await add("https://example.com/files/old.zip");
  dp.state.challenges.set("job_1", {decidable: true, challenge: {id: "ch-1", generation: 1, subject: "s", reason: "auth_required",
    methods: [], facts: [], authority: ""}});
  dp.setJob("job_1", {phase: "processing", reason: "input_required", actionability: "operator"});
  await popup.reload();
  const row = popup.locator('li.dp-job[data-job-id="job_1"]');
  await expect(row).toContainText("Waiting for you to sign in", {timeout: 15_000});
  await expect(row.getByRole("button", {name: "Sign in"})).toHaveCount(0);
  await expect(movable()).toHaveCount(0);
  expect(context.pages().some((page) => page.url().includes("/confirm/signin.html"))).toBe(false);
});

// ── candidate 2 (Gate 9 WS2-F2 and the window's lifecycle) ───────────────────

test("an answer is sent only for the exact question shown: one naming another is refused here, nothing sent", async () => {
  const window = await held();
  await window.getByTestId("username").fill(USER);
  // The window's message as if it still showed an earlier question (replaced since): the background
  // compares it with the question it holds and sends nothing under the other.
  const id = new URL(window.url()).searchParams.get("id");
  const reply = await window.evaluate(([id, user, secret]) => chrome.runtime.sendMessage({type: "dp-signin-answer", id,
    answer: {action: "answer", method: "username_password", fields: {username: user, password: secret},
      shown: {id: "ch-earlier", generation: 1, fingerprint: ""}}}), [id, USER, SECRET]);
  expect(reply.outcome).toBe("changed");
  // Nor the right id under another generation.
  const again = await window.evaluate(([id]) => chrome.runtime.sendMessage({type: "dp-signin-answer", id,
    answer: {action: "answer", method: "username_password", fields: {username: "u", password: "p"},
      shown: {id: "ch-1", generation: 2, fingerprint: ""}}}), [id]);
  expect(again.outcome).toBe("changed");
  expect(dp.state.answers).toHaveLength(0);
});

test("asked again for another server, what was typed is not carried to it", async () => {
  const window = await held();
  await window.getByTestId("username").fill(USER);
  await window.getByTestId("secret").fill(SECRET);
  // DownloadPulse now asks the same download's sign-in for the server it moved to.
  const now = dp.state.challenges.get("job_1");
  dp.state.challenges.set("job_1", {...now, challenge: {...now.challenge, generation: 2, authority: "mirror.example.com",
    recipient: "https://mirror.example.com"}});
  await expect(window.getByTestId("authority")).toHaveText("Sign in to https://mirror.example.com", {timeout: 15_000});
  await expect(window.getByTestId("username")).toHaveValue("");
  await expect(window.getByTestId("secret")).toHaveValue("");
  expect(dp.state.answers).toHaveLength(0);
});

test("a sign-in that cannot be read just now is not taken as answered: the window stays", async () => {
  const window = await held();
  const reads = () => dp.state.requests.filter((item) => item.method === "GET" && item.path.endsWith("/jobs/job_1/input")).length;
  dp.state.inputFail = true;
  const before = reads();
  // Two of the monitor's looks fail to read it; the window is still there, its question unchanged.
  await expect.poll(reads, {timeout: 15_000}).toBeGreaterThanOrEqual(before + 2);
  expect(window.isClosed()).toBe(false);
  await expect(window.getByRole("heading", {name: "Authentication Required"})).toBeVisible();
  // Read again, and answered: it closes only on DownloadPulse's word.
  dp.state.inputFail = false;
  await window.getByTestId("username").fill(USER);
  await window.getByTestId("secret").fill(SECRET);
  const closed = window.waitForEvent("close", {timeout: 15_000});
  await window.getByRole("button", {name: "Continue"}).click();
  await closed;
  expect(dp.state.answers).toHaveLength(1);
});

// ── candidate 3 (Gate 9 WS2-F4) ──────────────────────────────────────────────

// A test-only key-shaped file: no real key.
const KEY_FILE = {name: "id_test", mimeType: "text/plain",
  buffer: Buffer.from("-----BEGIN OPENSSH PRIVATE KEY-----\nprovider-key-sentinel\n-----END OPENSSH PRIVATE KEY-----\n")};
const KEY_METHOD = {methods: [{method: "username_private_key", fields: [{name: "username", required: true},
  {name: "private_key", required: true}, {name: "passphrase", required: false}]}]};

test("a key file still being read when the question is replaced is dropped; a new selection is taken", async () => {
  const window = await held(KEY_METHOD);
  const keyButton = window.locator('[data-action="key"]');
  await expect(keyButton).toHaveText("Select Keyfile");
  // The read is held until the test releases it.
  await window.evaluate(() => {
    const real = File.prototype.text;
    File.prototype.text = function () {
      return new Promise((resolve, reject) => {
        globalThis.releaseRead = () => { File.prototype.text = real; return real.call(this).then(resolve, reject); };
      });
    };
  });
  await window.getByTestId("key-input").setInputFiles(KEY_FILE);
  await window.waitForFunction(() => typeof globalThis.releaseRead === "function");
  // While it is read, DownloadPulse asks the download's sign-in for another server.
  const now = dp.state.challenges.get("job_1");
  dp.state.challenges.set("job_1", {...now, challenge: {...now.challenge, generation: 2, authority: "mirror.example.com",
    recipient: "https://mirror.example.com"}});
  await expect(window.getByTestId("authority")).toHaveText("Sign in to https://mirror.example.com", {timeout: 15_000});
  // The read completes after: it belongs to the replaced question -- not adopted, nothing said of it.
  await window.evaluate(() => globalThis.releaseRead());
  await expect(keyButton).toHaveText("Select Keyfile");
  await expect(keyButton).toHaveAttribute("aria-pressed", "false");
  await window.getByTestId("username").fill(USER);
  await window.getByRole("button", {name: "Continue"}).click();
  await expect(window.getByTestId("error")).toHaveText("Select a private key before continuing.");
  expect(dp.state.answers).toHaveLength(0);
  // The question now shown takes its own selection as before, and its answer names it.
  await window.getByTestId("key-input").setInputFiles(KEY_FILE);
  await expect(keyButton).toHaveText("Key supplied · Replace key");
  const closed = window.waitForEvent("close", {timeout: 15_000});
  await window.getByRole("button", {name: "Continue"}).click();
  await closed;
  expect(dp.state.answers).toHaveLength(1);
  expect(dp.state.answers[0]).toMatchObject({challenge_id: "ch-1", generation: 2, method: "username_private_key",
    username: USER});
  expect(dp.state.answers[0].private_key).toContain("provider-key-sentinel");
});

// ── AUDIT-1.0.16 correctives (R2-1, R2-2, R2-4) ──────────────────────────────

test("a download held at a sign-in never opens a sign-in window by itself: only its row's Sign in does", async () => {
  await add("https://example.com/files/locked.zip");
  dp.awaitSignIn("job_1");
  const row = popup.locator('li.dp-job[data-job-id="job_1"]');
  await expect(row).toContainText("Waiting for you to sign in", {timeout: 15_000});
  // The monitor has looked at it (it is shown waiting) and keeps looking: nothing opens.
  const lists = () => dp.state.requests.filter((item) => item.method === "GET" && item.path.startsWith("/api/browser/v1/jobs")).length;
  const before = lists();
  await expect.poll(lists, {timeout: 15_000}).toBeGreaterThanOrEqual(before + 2);
  expect(signInWindows()).toHaveLength(0);
  expect(dp.state.answers).toHaveLength(0);
});

test("a sign-in whose recipient DownloadPulse cannot name offers nothing to type, and sends nothing", async () => {
  const window = await held({recipient: ""});
  await expect(window.getByTestId("elsewhere")).toHaveText(
    "DownloadPulse can't tell which server would receive a sign-in for this download, so none can be entered here.");
  await expect(window.getByTestId("username")).toBeHidden();
  await expect(window.getByRole("button", {name: "Continue"})).toBeHidden();
  await expect(window.getByTestId("recipient-note")).toBeHidden();
  // Nor through the window's message: the background holds no question to answer.
  const id = new URL(window.url()).searchParams.get("id");
  const reply = await window.evaluate(([id, user, secret]) => chrome.runtime.sendMessage({type: "dp-signin-answer", id,
    answer: {action: "answer", method: "username_password", fields: {username: user, password: secret},
      shown: {id: "ch-1", generation: 1, fingerprint: ""}}}), [id, USER, SECRET]);
  expect(reply.outcome).toBe("invalid_request");
  expect(dp.state.answers).toHaveLength(0);
});

test("a connection removed while its sign-in is open: the window closes and nothing more is asked or sent", async () => {
  const window = await held();
  await window.getByTestId("username").fill(USER);
  const closed = window.waitForEvent("close", {timeout: 15_000});
  await popup.getByRole("button", {name: "Settings"}).click();
  await popup.getByRole("button", {name: "Disconnect"}).click();
  await popup.getByTestId("dialog-confirm").click();
  await closed;
  const reads = () => dp.state.requests.filter((item) => item.path.endsWith("/jobs/job_1/input")).length;
  const after = reads();
  await popup.waitForTimeout(3_000);
  expect(reads()).toBe(after);
  expect(dp.state.answers).toHaveLength(0);
});

test("a connection whose token changed (re-paired) while its sign-in is open: nothing is sent under it, the window closes", async () => {
  const window = await held();
  const id = new URL(window.url()).searchParams.get("id");
  const closed = window.waitForEvent("close", {timeout: 15_000});
  // Re-paired, and the window's answer given at once (sent here from the popup, the same extension origin, as
  // the window closes when it is refused): the connection now holds another token than the one the window
  // opened under, so the answer is refused before it is sent, and the window closes.
  const reply = await popup.evaluate(([id, user, secret]) => new Promise((resolve, reject) => {
    const opening = indexedDB.open("downloadpulse", 1);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const store = opening.result.transaction("secrets", "readwrite").objectStore("secrets");
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const key of keys.result) if (String(key).startsWith("token@")) store.put("dp_repaired-token-sentinel", key);
        store.transaction.oncomplete = () => resolve(chrome.runtime.sendMessage({type: "dp-signin-answer", id,
          answer: {action: "answer", method: "username_password", fields: {username: user, password: secret},
            shown: {id: "ch-1", generation: 1, fingerprint: ""}}}));
      };
    };
  }), [id, USER, SECRET]);
  expect(reply.outcome).toBe("not_connected");
  await closed;
  expect(dp.state.answers).toHaveLength(0);
});

test("a question replaced while shown is not decided until it has been in front a moment; an answer names only it", async () => {
  const window = await held();
  const go = window.getByRole("button", {name: "Continue"});
  await expect(go).toBeEnabled();
  await window.getByTestId("username").fill(USER);
  await window.getByTestId("secret").fill(SECRET);
  const now = dp.state.challenges.get("job_1");
  dp.state.challenges.set("job_1", {...now, challenge: {...now.challenge, id: "ch-2", generation: 1}});
  // Shown anew: disarmed at once, armed again after its own moment in front.
  await expect(window.getByTestId("error")).toHaveText("Authentication requirements changed. Review the available method and try again.", {timeout: 15_000});
  await expect(go).toBeDisabled({timeout: 400});
  await expect(go).toBeEnabled();
  const closed = window.waitForEvent("close", {timeout: 15_000});
  await go.click();
  await closed;
  expect(dp.state.answers).toHaveLength(1);
  expect(dp.state.answers[0]).toMatchObject({challenge_id: "ch-2", generation: 1});
});

// ── G9-R corrections (F2, F3, F7) ─────────────────────────────────────────────

test("re-paired after the window's checks passed but before its answer leaves: the request fence refuses it, nothing is sent", async () => {
  const window = await held();
  await window.getByTestId("username").fill(USER);
  await window.getByTestId("secret").fill(SECRET);
  const go = window.getByRole("button", {name: "Continue"});
  await expect(go).toBeEnabled();
  // Hold the answer's own fresh identity proof open: by then every step check has passed.
  let release, entered;
  const reached = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const checks = dp.state.identityChecks.length;
  dp.state.holdIdentity = () => { entered(); return gate; };
  const closed = window.waitForEvent("close", {timeout: 15_000});
  await go.click();
  await reached;
  dp.state.holdIdentity = null;
  // Re-paired now: the connection holds another token than the one the window opened under.
  await popup.evaluate(() => new Promise((resolve, reject) => {
    const opening = indexedDB.open("downloadpulse", 1);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const store = opening.result.transaction("secrets", "readwrite").objectStore("secrets");
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const key of keys.result) if (String(key).startsWith("token@")) store.put("dp_repaired-token-sentinel", key);
        store.transaction.oncomplete = () => resolve(undefined);
      };
    };
  }));
  release();
  await closed;
  // The proof completed (the old token still proves), so only the last check -- immediately before the
  // request leaves -- stood between it and the send: no answer request reached DownloadPulse.
  expect(dp.state.identityChecks.length).toBeGreaterThan(checks);
  expect(dp.state.requests.filter((item) => item.method === "POST" && item.path.endsWith("/jobs/job_1/input"))).toHaveLength(0);
  expect(dp.state.answers).toHaveLength(0);
});

test("the recipient changing under the same question is a new decision: shown anew, and an answer for the earlier one sends nothing", async () => {
  const window = await held();
  await window.getByTestId("username").fill(USER);
  const id = new URL(window.url()).searchParams.get("id");
  const shown = await window.evaluate(() => document.querySelector('[data-testid="authority"]').textContent);
  const now = dp.state.challenges.get("job_1");
  // Same id and generation; the server the answer would sign in to moved.
  dp.state.challenges.set("job_1", {...now, challenge: {...now.challenge, recipient: "https://mirror.example.com"}});
  await expect(window.getByTestId("authority")).toHaveText("Sign in to https://mirror.example.com", {timeout: 15_000});
  expect(shown).toBe("Sign in to https://files.example.com");
  await expect(window.getByTestId("username")).toHaveValue("");
  const stale = JSON.stringify(["ch-1", 1, "https://files.example.com", "auth_required", ["username_password"], ""]);
  const reply = await popup.evaluate(([id, user, secret, binding]) => chrome.runtime.sendMessage({type: "dp-signin-answer", id,
    answer: {action: "answer", method: "username_password", fields: {username: user, password: secret},
      shown: {id: "ch-1", generation: 1, fingerprint: "", binding}}}), [id, USER, SECRET, stale]);
  expect(reply.outcome).toBe("changed");
  expect(dp.state.answers).toHaveLength(0);
});

test("a server's identity is confirmed even where no credential recipient is named: no credential note, nothing typed", async () => {
  const window = await held({reason: "server_identity_required", recipient: "", methods: [{method: "server_identity", fields: []}],
    facts: [{name: "server_host", value: "sftp.example.com"}, {name: "server_identity_algorithm", value: "ed25519"},
      {name: "server_identity_fingerprint", value: "SHA256:fake-fingerprint-for-tests"}]});
  await expect(window.getByRole("heading", {name: "Verify Server Identity"})).toBeVisible();
  await expect(window.getByTestId("recipient-note")).toBeHidden();
  await expect(window.getByTestId("username")).toBeHidden();
  const closed = window.waitForEvent("close", {timeout: 15_000});
  await window.getByRole("button", {name: "Verify & Continue"}).click();
  await closed;
  expect(dp.state.answers).toEqual([{job: "job_1", challenge_id: "ch-1", generation: 1, method: "server_identity"}]);
});
