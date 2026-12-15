// SPDX-License-Identifier: GPL-2.0-or-later
// A download's sign-in (1.0.16, WS2.1). DownloadPulse alone decides that a download sent from this
// browser needs a sign-in, and what it may be: its own question (INPUT_REQUIRED), the one its app
// shows. This shows that same question in DownloadPulse's own small window (the confirm window's
// shell, src/confirm) and answers it through the browser API, within its boundaries: only this
// browser's own job; only the current question, by its id and generation; answered only where
// DownloadPulse says this browser may (``decidable``), and only over a connection that may carry a
// sign-in (server.ts signInMaySend). An answer is received, not yet accepted: the window waits for
// DownloadPulse to say the question is answered (it closes) or asks again (a refused sign-in: it stays,
// with what was typed). Cancel Transfer is the job's own Remove; closing the window decides nothing.
// What the person types lives in the window and in the one message that carries it here, never in
// storage, a log or any other request.

import {appearanceFor, serverAppearances, type Appearance} from "../shared/appearance";
import {servers, token} from "../shared/connection";
import {answerInput, readInput, signInMaySend, withdrawJob, type InputChallenge} from "../shared/server";
import {forgetSentKey} from "./sent-keys";

/** What the window shows: the question, or why it is answered in DownloadPulse instead. */
export interface SignInQuestion {
  challenge: InputChallenge | null;
  /** Why the question isn't answered here: "elsewhere" (DownloadPulse says so) or "insecure" (this connection). */
  elsewhere: "" | "elsewhere" | "insecure";
  appearance: Appearance | null;
  to?: string;
  toLook?: Appearance | null;
}

interface Open { server: string; job: string; question: SignInQuestion; windowId?: number; viewTabId?: number;
  busy: boolean }

const open = new Map<string, Open>();
/** How often an answer in flight looks for DownloadPulse's verdict (the app's own dialog does the same). */
const OUTCOME_MS = 500;

const identity = (challenge: InputChallenge | null): string => (challenge ? `${challenge.id}:${challenge.generation}` : "");
const fingerprint = (challenge: InputChallenge | null): string =>
  challenge?.facts.find((fact) => fact.name === "server_identity_fingerprint")?.value.trim() ?? "";

/**
 * What DownloadPulse asks now: the question; ``null`` only when it says nothing waits (authoritative);
 * ``UNOBSERVED`` when it could not be read (unreachable, an error): nothing is concluded from that --
 * an open window stays as it is, and its answer still names the question it shows.
 */
const UNOBSERVED = "unobserved" as const;
async function question(server: string, browserToken: string, job: string):
    Promise<Omit<SignInQuestion, "appearance"> | null | typeof UNOBSERVED> {
  let asked;
  try {
    asked = await readInput(server, browserToken, job);
  } catch {
    return UNOBSERVED;
  }
  if (!asked.awaiting) return null;
  if (!asked.decidable) return {challenge: null, elsewhere: "elsewhere"};
  if (!(await signInMaySend(server, browserToken))) return {challenge: null, elsewhere: "insecure"};
  return {challenge: asked.challenge, elsewhere: ""};
}

/** Open the job's sign-in, or bring its window forward; ``false`` when nothing is waiting for one. */
export async function openSignIn(server: string, job: string): Promise<boolean> {
  for (const entry of open.values()) {
    if (entry.server === server && entry.job === job) {
      if (entry.windowId !== undefined) await chrome.windows.update(entry.windowId, {focused: true}).catch(() => undefined);
      return true;
    }
  }
  const browserToken = await token(server);
  if (!browserToken) return false;
  const asked = await question(server, browserToken, job);
  if (!asked || asked === UNOBSERVED) return false;
  const saved = await servers();
  const name = saved.length > 1 ? saved.find((item) => item.server === server)?.name : undefined;
  const shown: SignInQuestion = {...asked, appearance: await appearanceFor(server),
    ...(name ? {to: name, toLook: (await serverAppearances())[server] ?? null} : {})};
  const id = crypto.randomUUID();
  open.set(id, {server, job, question: shown, busy: false});
  const url = chrome.runtime.getURL(`confirm/signin.html?id=${id}`);
  try {
    if (chrome.windows?.create) {
      const made = await chrome.windows.create({url, type: "popup", width: 420, height: 360, focused: true});
      const entry = open.get(id);
      if (entry && made?.id !== undefined) entry.windowId = made.id;
    } else {
      const made = await chrome.tabs.create({url, active: true});
      const entry = open.get(id);
      if (entry && made?.id !== undefined) entry.viewTabId = made.id;
    }
  } catch {
    open.delete(id);
    return false;
  }
  return true;
}

/** The window asks for its question. */
export function signInShown(id: string): SignInQuestion | null {
  return open.get(id)?.question ?? null;
}

/**
 * The window's answer: ``{action: "answer", method, fields}`` or ``{action: "cancel"}`` (Cancel
 * Transfer: the job's Remove). Answers ``{outcome}``: ``"done"`` (the window is closed), ``"rejected"``
 * or ``"changed"`` with the question as DownloadPulse asks it now, ``"elsewhere"``/``"insecure"``, or a
 * refusal code; the window stays open to say it.
 */
export async function signInAnswered(id: string, answer: unknown): Promise<{outcome: string; question?: SignInQuestion}> {
  const entry = open.get(id);
  if (!entry || entry.busy || !answer || typeof answer !== "object") return {outcome: "failed"};
  const browserToken = await token(entry.server);
  if (!browserToken) return {outcome: "not_connected"};
  const {action, method, fields, shown} = answer as {action?: unknown; method?: unknown; fields?: unknown; shown?: unknown};
  const challenge = entry.question.challenge;
  entry.busy = true;
  try {
    if (action === "cancel") {
      await withdrawJob(entry.server, browserToken, entry.job);
      await forgetSentKey(entry.job);
      await close(id);
      return {outcome: "done"};
    }
    if (action !== "answer" || !challenge || typeof method !== "string" || !fields || typeof fields !== "object"
        || !challenge.methods.some((item) => item.method === method)) {
      return {outcome: "invalid_request"};
    }
    // The answer is for the exact question the window showed -- its id, its generation and, for a
    // server's identity, its fingerprint. Asked anew since (here or in DownloadPulse): nothing is sent
    // under the new question; the window is shown it instead.
    const named = shown as {id?: unknown; generation?: unknown; fingerprint?: unknown} | null | undefined;
    if (!named || named.id !== challenge.id || named.generation !== challenge.generation
        || (named.fingerprint ?? "") !== fingerprint(challenge)) {
      return {outcome: "changed", question: entry.question};
    }
    // Only the chosen method's own fields, as text: nothing else is sent.
    const allowed = new Set(challenge.methods.find((item) => item.method === method)!.fields.map((field) => field.name));
    const sent: Record<string, string> = {};
    for (const [name, value] of Object.entries(fields as Record<string, unknown>)) {
      if (allowed.has(name) && typeof value === "string" && value) sent[name] = value;
    }
    const outcome = await answerInput(entry.server, browserToken, entry.job, challenge, method, sent).catch(() => "failed");
    for (const name of Object.keys(sent)) sent[name] = "";
    if (outcome === "accepted") return await verdict(id, browserToken, identity(challenge));
    if (outcome === "input_not_pending" || outcome === "job_withdrawn") {
      await close(id);
      return {outcome: "done"};
    }
    if (outcome === "input_stale" || outcome === "input_elsewhere" || outcome === "insecure") {
      return await reask(id, browserToken, outcome === "input_stale" ? "changed" : outcome === "insecure" ? "insecure"
        : "elsewhere");
    }
    return {outcome};
  } finally {
    const still = open.get(id);
    if (still) still.busy = false;
  }
}

/** Ask DownloadPulse the question again: closed when nothing waits any more. */
async function reask(id: string, browserToken: string, outcome: string): Promise<{outcome: string; question?: SignInQuestion}> {
  const entry = open.get(id);
  if (!entry) return {outcome: "done"};
  const asked = await question(entry.server, browserToken, entry.job);
  if (asked === UNOBSERVED) return {outcome: "failed", question: entry.question};
  if (!asked) {
    await close(id);
    return {outcome: "done"};
  }
  entry.question = {...entry.question, ...asked};
  return {outcome, question: entry.question};
}

/**
 * After an answer was received: DownloadPulse's verdict, read until it gives one -- the question gone
 * (answered: the window closes) or asked again (a refused sign-in: a new generation of the same question,
 * shown with what was typed kept), as the app's own dialog waits. While the window stays open only.
 */
async function verdict(id: string, browserToken: string, answered: string): Promise<{outcome: string; question?: SignInQuestion}> {
  for (;;) {
    const entry = open.get(id);
    if (!entry) return {outcome: "done"};
    const asked = await readInput(entry.server, browserToken, entry.job).catch(() => undefined);
    if (asked !== undefined) {
      const now = asked.awaiting && asked.decidable ? asked.challenge : null;
      if (!asked.awaiting || (now && now.subject !== entry.question.challenge?.subject)) {
        // Answered (or another question of the same download, which is its own): this one is done.
        await close(id);
        return {outcome: "done"};
      }
      if (!asked.decidable) return await reask(id, browserToken, "elsewhere");
      if (identity(now) !== answered) {
        entry.question = {...entry.question, challenge: now, elsewhere: ""};
        return {outcome: "rejected", question: entry.question};
      }
    }
    await new Promise((resolve) => setTimeout(resolve, OUTCOME_MS));
  }
}

/**
 * The monitor saw this job (each of its looks, while a window is open): a job no longer waiting closes
 * its window; a question asked anew meanwhile (answered or refused in DownloadPulse) is shown as it is now.
 */
export async function signInFollows(server: string, job: string, waiting: boolean): Promise<void> {
  for (const [id, entry] of open) {
    if (entry.server !== server || entry.job !== job || entry.busy) continue;
    if (!waiting) {
      await close(id);
      continue;
    }
    const browserToken = await token(server);
    if (!browserToken) continue;
    const asked = await question(server, browserToken, job);
    if (asked === UNOBSERVED) continue;
    if (!asked) {
      await close(id);
      continue;
    }
    if (identity(asked.challenge) !== identity(entry.question.challenge) || asked.elsewhere !== entry.question.elsewhere) {
      const sameSubject = asked.challenge && entry.question.challenge && asked.challenge.subject === entry.question.challenge.subject;
      if (entry.question.challenge && asked.challenge && !sameSubject) {
        await close(id);
        continue;
      }
      entry.question = {...entry.question, ...asked};
      void chrome.runtime.sendMessage({type: "dp-signin-update", id, question: entry.question}).catch(() => undefined);
    }
  }
}

/** Whether a sign-in window is open for this job (the monitor looks again only then). */
export function signInOpen(server: string, job: string): boolean {
  for (const entry of open.values()) if (entry.server === server && entry.job === job) return true;
  return false;
}

async function close(id: string): Promise<void> {
  const entry = open.get(id);
  open.delete(id);
  try {
    if (entry?.windowId !== undefined) await chrome.windows.remove(entry.windowId);
    else if (entry?.viewTabId !== undefined) await chrome.tabs.remove(entry.viewTabId);
  } catch {
    // already closed
  }
}

chrome.windows?.onRemoved?.addListener((windowId) => {
  for (const [id, entry] of open) if (entry.windowId === windowId) open.delete(id);
});
chrome.tabs?.onRemoved?.addListener((tabId) => {
  for (const [id, entry] of open) if (entry.viewTabId === tabId) open.delete(id);
});
