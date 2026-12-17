// SPDX-License-Identifier: GPL-2.0-or-later
// The one monitor of this browser's downloads (WS-E3 B1, B2, B5). It reads
// the job list by change cursor into a non-secret cache (storage.session)
// that the popup renders, animates the toolbar icon while anything is
// active (the icon updates keep the background alive, spike S2), and raises
// a notification when a job completes, fails or needs attention. It runs
// only while a job is unsettled or the popup is open.

import {openChoice} from "./choose";
import {signInFollows, signInOpen} from "./signin";
import {connections, forgetConnectionRefused, notifications, servers, token, whileConnectedWith, type NotifyKind} from "../shared/connection";
import {stateKey} from "../shared/server-state";
import {clearedFor, unmarkCleared, writeCleared, type ClearedEntry} from "../shared/cleared";
import {message} from "../shared/i18n";
import {jobName} from "../shared/job-name";
import {active, listJobs, secureLost, ServerError, unsettled, type Job} from "../shared/server";
import {restIcon, themedIcon} from "./icon";
import {forgetSentKey} from "./sent-keys";

const ALARM = "dp-monitor";
const POLL_MS = 2000;
const FRAME_MS = 125;
const POPUP_GRACE_MS = 7000;
const KEEP = 100;

let running = false;
let popupSeenAt = 0;

export {active, unsettled};

/** ``server``'s downloads as last seen (each server's under its own key: server-state.ts). */
export async function cachedJobs(server: string): Promise<Record<string, Job>> {
  const key = stateKey(server, "jobs");
  return ((await chrome.storage.session.get(key))[key] as Record<string, Job> | undefined) ?? {};
}

/** Every saved server's downloads, together (what the wake-up alarm follows). */
async function everyJob(): Promise<Job[]> {
  const servers = Object.keys(await connections());
  return (await Promise.all(servers.map(cachedJobs))).flatMap((jobs) => Object.values(jobs));
}

/**
 * The downloads of the servers that answered their last listing (what the icon follows): a
 * server that cannot be reached is not known to be downloading anything, so the icon does not
 * breathe for it -- and its redraws do not keep the background awake (1.0.3, review 2026-11-22).
 */
async function answeringJobs(): Promise<Job[]> {
  const servers = Object.keys(await connections());
  const reach = await chrome.storage.session.get(servers.map((server) => stateKey(server, "reach")));
  const answering = servers.filter((server) => (reach[stateKey(server, "reach")] as {ok?: boolean} | undefined)?.ok);
  return (await Promise.all(answering.map(cachedJobs))).flatMap((jobs) => Object.values(jobs));
}

/** The popup is open: keep the list fresh while it is. */
export function popupOpen(): void {
  popupSeenAt = Date.now();
  wake();
}

export function wake(): void {
  if (running) return;
  running = true;
  void loop().finally(() => { running = false; });
}

// The activity mark (operator, 2026-11-18): DownloadPulse's own icon,
// breathing -- the whole logo fades out and back in, one breath every
// FRAMES frames of FRAME_MS (2 s), down to LOWEST opacity.
const FRAMES = 16;
const LOWEST = 0.3;
const logos = new Map<number, Promise<ImageBitmap>>();

function logo(size: number): Promise<ImageBitmap> {
  let bitmap = logos.get(size);
  if (!bitmap) {
    bitmap = fetch(chrome.runtime.getURL(`icons/icon-${size}.png`)).then((r) => r.blob()).then((b) => createImageBitmap(b));
    logos.set(size, bitmap);
  }
  return bitmap;
}

/** The logo's opacity at ``frame``: 1 at the start of a breath, LOWEST halfway. */
export function breath(frame: number): number {
  return LOWEST + (1 - LOWEST) * (0.5 + 0.5 * Math.cos(2 * Math.PI * (frame % FRAMES) / FRAMES));
}

/** One frame of the breath at ``size`` px: the themed mark, else the static icon. */
export async function activityFrame(frame: number, size: number): Promise<ImageData> {
  const themed = await themedIcon(size, breath(frame));
  if (themed) return themed;
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext("2d")!;
  context.globalAlpha = breath(frame);
  context.drawImage(await logo(size), 0, 0, size, size);
  return context.getImageData(0, 0, size, size);
}

async function drawRing(frame: number): Promise<void> {
  if (!chrome.action?.setIcon) return;   // a browser that cannot redraw the toolbar icon
  await chrome.action.setIcon({imageData: {16: await activityFrame(frame, 16), 32: await activityFrame(frame, 32)}});
}

async function restoreIcon(): Promise<void> {
  await restIcon();
}

/** B5: what a transition into ``job`` deserves, once per job and state. */
function notice(job: Job, before: Job | undefined): NotifyKind | null {
  if (job.phase === "completed" && before?.phase !== "completed") return "completed";
  if (job.phase === "failed" && before?.phase !== "failed") return "failed";
  if (unsettled(job) && job.actionability === "operator" && before?.actionability !== "operator") return "attention";
  return null;
}

async function notify(server: string, browserToken: string, job: Job, kind: NotifyKind): Promise<void> {
  // Only the notifications the person keeps on for the server the download is on (WS-E4; each
  // server's own, EC09), where the browser has them. Off, nothing else changes: the download is
  // followed, listed and its toolbar mark drawn as before, and a choice made later raises
  // nothing for what has already happened (the transition was seen once).
  if (!chrome.notifications?.create) return;
  if (!(await notifications(server))[kind]) return;
  const seen = stateKey(server, "jobsNotified");
  const id = `dp:${job.id}:${kind}`;
  const key = kind === "completed" ? "notifyCompleted" : kind === "failed" ? "notifyFailed" : "notifyAttention";
  // With two or more servers, the notification names the one the download is on, and its ID
  // carries it (two servers may each have a job of the same ID) (WS-X1).
  const all = await servers();
  const named = all.length > 1 ? all.find((item) => item.server === server)?.name : undefined;
  // Only while still connected with the token this download was listed with (AUDIT-1.0.17 R2-2):
  // a listing read before a disconnect, or before the connection was renewed as another account,
  // neither notifies nor marks anything as seen for the connection there now.
  await whileConnectedWith(server, browserToken, async () => {
    const notified = ((await chrome.storage.session.get(seen))[seen] as string[] | undefined) ?? [];
    if (notified.includes(id)) return;
    await chrome.storage.session.set({[seen]: [...notified, id].slice(-300)});
    await chrome.notifications.create(named ? `${id}:${encodeURIComponent(server)}` : id, {type: "basic",
      iconUrl: "icons/icon-128.png", title: named ? `${message("extName")} · ${named}` : message("extName"),
      message: message(key, [jobName(job)])});
  });
}

/** Every saved connection that may be used is looked at; whether any could be. */
async function poll(): Promise<boolean> {
  const servers = Object.keys(await connections());
  const results = await Promise.all(servers.map(pollServer));
  return results.some(Boolean);
}

async function pollServer(server: string): Promise<boolean> {
  const browserToken = await token(server);
  if (!browserToken) return false;
  const jobs = await cachedJobs(server);
  const CURSOR = stateKey(server, "jobsCursor"), REACH = stateKey(server, "reach"), JOBS = stateKey(server, "jobs");
  let cursor = Number((await chrome.storage.session.get(CURSOR))[CURSOR] ?? 0);
  try {
    for (let page = 0; page < 10; page++) {
      const listing = await listJobs(server, browserToken, cursor);
      for (const job of listing.jobs) {
        const kind = notice(job, jobs[job.id]);
        // A job first seen already settled (an earlier session's) is listed quietly.
        if (kind && (jobs[job.id] || unsettled(job) || cursor > 0)) await notify(server, browserToken, job, kind);
        // A playlist sent from here, now waiting for its videos to be chosen (B3-3): its choice opens
        // once, as it starts waiting; after that its row opens it again.
        if (job.reason === "selection_required" && jobs[job.id]?.reason !== "selection_required") {
          void openChoice(server, job.id).catch(() => undefined);
        }
        // A download sent from here that DownloadPulse now holds at a sign-in (1.0.16, WS2.1) is shown
        // waiting, with its row's Sign in: its sign-in opens only from that, never by itself -- a sign-in
        // goes to another server, so it is asked for only when the person asks (AUDIT-1.0.16 R2-1).
        // Settled (finished, failed, or removed in DownloadPulse itself): sending it again is a
        // new request, never a replay of this job (review, 2026-11-19).
        if (!unsettled(job) && (!jobs[job.id] || unsettled(jobs[job.id]!))) await forgetSentKey(job.id);
        jobs[job.id] = job;
      }
      cursor = listing.next_cursor;
      if (!listing.more) break;
    }
    // An open sign-in follows DownloadPulse at each look: closed once its download no longer waits, and
    // shown anew when its question was answered or asked again there (which moves no cursor).
    for (const [id, job] of Object.entries(jobs)) {
      if (signInOpen(server, id)) await signInFollows(server, id, job.reason === "input_required").catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof ServerError && error.failure === "unauthorized") {
      // Disconnected in DownloadPulse (Connected browsers): forget that one here, and say so.
      await forgetConnectionRefused(server, browserToken);
      return false;
    }
    // Unreachable for now: try again next time -- while still connected with this token. A
    // DownloadPulse that answers but cannot prove this secured connection is not "unreachable":
    // it is named so (``trust``), and the popup offers connecting again (AC-01).
    const trust = error instanceof ServerError && error.failure === "trust_failed";
    return whileConnectedWith(server, browserToken, () => chrome.storage.session.set({[REACH]: {ok: false, at: Date.now(), trust}}));
  }
  // Active again in DownloadPulse (a retry): a cleared one is listed again, and stays listed
  // once it settles (cleared.ts).
  const cleared = (await clearedFor([server]))[server]!;
  const again = Object.values(jobs).filter((job) => unsettled(job) && job.id in cleared && job.cursor > cleared[job.id]!);
  if (again.length) await whileConnectedWith(server, browserToken, () => unmarkCleared(server, again.map((job) => job.id)));
  const kept = Object.values(jobs).sort((a, b) => b.cursor - a.cursor).slice(0, KEEP);
  // Disconnected (or reconnected as another identity) while this was read: its list went with
  // that connection, and is never written back (operator, 2026-11-22).
  return whileConnectedWith(server, browserToken, () => chrome.storage.session.set({
    [JOBS]: Object.fromEntries(kept.map((job) => [job.id, job])), [CURSOR]: cursor,
    // ``lost``: DownloadPulse answers, but no longer holds this connection's trust (a restored
    // backup, or its key unrecoverable there): offered "Secure connection" again (AC-01 B2).
    [REACH]: {ok: true, at: Date.now(), lost: secureLost(server)}}));
}

/**
 * The popup's Clear or Remove from list (``dp-mark-cleared``): each server's entries are written
 * only while it is still connected, with the token it has now, in turn with every connection
 * change. A popup still showing a server disconnected since writes nothing for it (R2-D1).
 */
export async function keepCleared(entries: unknown): Promise<void> {
  if (!Array.isArray(entries)) return;
  const valid = entries.filter((entry): entry is ClearedEntry => typeof entry === "object" && entry !== null
    && typeof entry.server === "string" && typeof entry.id === "string" && entry.id !== ""
    && typeof entry.cursor === "number" && Number.isFinite(entry.cursor));
  for (const server of new Set(valid.map((entry) => entry.server))) {
    const browserToken = await token(server);
    if (!browserToken) continue;
    await whileConnectedWith(server, browserToken, () => writeCleared(valid.filter((entry) => entry.server === server)));
  }
}

async function loop(): Promise<void> {
  let frame = 0;
  let polledAt = 0;
  let ringing = false;
  let alarmed: boolean | null = null;
  try {
    for (;;) {
      if (Date.now() - polledAt >= POLL_MS) {
        polledAt = Date.now();
        if (!(await poll())) {
          // No connection left to follow: no wake-up stays scheduled (review, 2026-11-19).
          await chrome.alarms.clear(ALARM);
          break;
        }
      }
      const jobs = await everyJob();
      const anyUnsettled = jobs.some(unsettled);
      // The wake-up alarm is set or cleared when that changes, not on every pass (review, 2026-11-19).
      if (anyUnsettled !== alarmed) {
        alarmed = anyUnsettled;
        if (anyUnsettled) await chrome.alarms.create(ALARM, {periodInMinutes: 1});
        else await chrome.alarms.clear(ALARM);
      }
      if (!anyUnsettled && Date.now() - popupSeenAt > POPUP_GRACE_MS) break;
      if ((await answeringJobs()).some(active)) {
        ringing = true;
        await drawRing(frame++);
      } else if (ringing) {
        ringing = false;
        await restoreIcon();
      }
      // Frames only while the icon breathes; otherwise (only paused jobs, or the popup open
      // with nothing active) the loop wakes at the polling pace, not every frame.
      await new Promise((resolve) => setTimeout(resolve, ringing ? FRAME_MS : Math.max(FRAME_MS, POLL_MS - (Date.now() - polledAt))));
    }
  } finally {
    if (ringing) await restoreIcon();
  }
}

chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM) wake(); });
// A notification about one of this browser's downloads opens the extension's
// own popup, on that download (operator, 2026-11-18). Where the browser does
// not let an extension open its toolbar popup from code (Firefox may require
// a user action), the same popup page opens in a window of its own size, or, in a browser
// without windows (Firefox for Android), in a tab.
chrome.notifications?.onClicked.addListener((id) => {
  if (!id.startsWith("dp:")) return;
  const [, job = "", , server = ""] = id.split(":");
  void (async () => {
    await chrome.storage.session.set({focusJob: job, focusServer: decodeURIComponent(server)});
    await chrome.notifications.clear(id);
    try {
      await chrome.action.openPopup();
    } catch {
      const url = chrome.runtime.getURL(`popup/popup.html?job=${encodeURIComponent(job)}&server=${server}`);
      if (chrome.windows?.create) await chrome.windows.create({url, type: "popup", width: 380, height: 600, focused: true});
      else await chrome.tabs.create({url});
    }
  })();
});
