// SPDX-License-Identifier: GPL-2.0-or-later
// A download's sign-in (background/signin.ts, 1.0.16 WS2.1): DownloadPulse's own Authentication
// Required question in its small window, as its app's dialog asks it -- the fields the question
// declares (Username and Password; Select Keyfile and an optional Passphrase where a private key is
// accepted), the server it signs in to when that is not the download's own, the server's identity
// when it is asked to be confirmed. Continue answers; the window stays busy until DownloadPulse says
// the question is answered (it closes) or asks again (a refused sign-in: said, what was typed kept).
// Cancel Transfer removes the download; Close and Escape decide nothing (the row opens it again). It
// starts on Close, and Continue and Cancel Transfer answer only once it has been in front a moment
// (armed.ts). Where DownloadPulse says this browser may not answer, or this
// connection may not carry a sign-in, it says to sign in there instead. What is typed lives only in
// this window's fields and in the one message that carries an answer; it is never stored.
//
// It names the download and the server DownloadPulse signs in to with what is typed (DownloadPulse
// receives it and uses it there; the person enters that server's credentials) and,
// where DownloadPulse can't name that server, offers nothing to type (AUDIT-1.0.16 R2-1). Whenever it
// shows a different decision -- another question, generation, fingerprint, server or way to sign in --
// it waits that moment again before anything decides it, and an answer names only the question it was
// armed for (AUDIT-1.0.16 R2-4).

import type {Appearance} from "../shared/appearance";
import {localize, message} from "../shared/i18n";
import type {InputChallenge} from "../shared/server";
import {armWhileInFront} from "./armed";
import {presentWindow} from "./fit";
import {drawSentTo} from "./sent-to";

interface Question { challenge: InputChallenge | null; elsewhere: "" | "elsewhere" | "insecure" | "unknown";
  download?: string; appearance: Appearance | null; to?: string; toLook?: Appearance | null }

const PASSWORD = "username_password", KEY = "username_private_key", IDENTITY = "server_identity";
const MAX_KEY_BYTES = 256 * 1024;
const ERRORS: Record<string, string> = {
  rejected: "signinFailed", changed: "signinChanged", not_connected: "sendNotConnected", failed: "signinNotSent",
  input_not_accepted: "signinFailed", invalid_request: "signinChanged",
};

const id = new URLSearchParams(location.search).get("id") ?? "";
const $ = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
const go = $<HTMLButtonElement>('[data-action="continue"]');
const cancel = $<HTMLButtonElement>('[data-action="cancel"]');
const closer = $<HTMLButtonElement>('[data-action="close"]');
const keyButton = $<HTMLButtonElement>('[data-action="key"]');
const keyInput = $<HTMLInputElement>('[data-testid="key-input"]');
const username = $<HTMLInputElement>('[data-testid="username"]');
const secret = $<HTMLInputElement>('[data-testid="secret"]');

let challenge: InputChallenge | null = null;
let busy = false;
let armed = false;
// The decision the window was armed for (``decision``), and how to start its wait again.
let armedFor = "";
let rearm: () => void = () => undefined;
// The window's own transient state: the selected key, and the password and passphrase each kept
// while the other is shown (as the app's dialog keeps them). Cleared as the window goes.
const typed = {password: "", passphrase: "", key: ""};
let mode: "password" | "key" | "identity" = "password";
// Each key-file selection's ticket: a read completes into the window only while it is still the latest
// selection, for the very question shown when it began (WS2-F4).
let keySelection = 0;

const offers = (method: string): boolean => Boolean(challenge?.methods.some((item) => item.method === method));
const required = (method: string, field: string): boolean =>
  Boolean(challenge?.methods.find((item) => item.method === method)?.fields.find((item) => item.name === field)?.required);
const fact = (name: string): string => challenge?.facts.find((item) => item.name === name)?.value.trim() ?? "";
const identityQuestion = (): boolean => challenge?.reason === "server_identity_required";
/** Everything a decision here is about: the question, its generation, the server's fingerprint, the
 *  server that receives the answer and the ways it may be answered. Words alone (a language) are not. */
const decision = (value: InputChallenge | null): string => value ? JSON.stringify([value.binding, value.id, value.generation,
  value.facts.find((item) => item.name === "server_identity_fingerprint")?.value.trim() ?? "", value.recipient,
  value.reason, value.methods.map((item) => item.method)]) : "";

function error(key: string): void {
  const line = $('[data-testid="error"]');
  line.textContent = key ? message(key) : "";
  line.hidden = !key;
}

function keep(): void {
  if (mode === "key") typed.passphrase = secret.value;
  else if (mode === "password") typed.password = secret.value;
}

function chooseMode(): void {
  if (offers(IDENTITY) && !offers(PASSWORD) && !offers(KEY)) mode = "identity";
  else if (typed.key && offers(KEY)) mode = "key";
  else if (offers(PASSWORD)) mode = "password";
  else mode = "key";
}

function update(): void {
  const answering = Boolean(challenge);
  go.disabled = busy || !armed || !answering;
  cancel.disabled = busy || !armed;
  keyButton.disabled = closer.disabled = busy;
  username.disabled = secret.disabled = busy;
  go.textContent = message(busy ? (identityQuestion() ? "signinVerifying" : "signinAuthenticating")
    : identityQuestion() ? "signinVerifyContinue" : "signinContinue");
  $("main").setAttribute("aria-busy", String(busy));
}

/**
 * Draw the question as DownloadPulse asks it now. What was typed is kept only for the same question
 * asked again (a refused sign-in: its next generation -- same subject, same server, same reason);
 * anything else -- another question, another server to sign in to -- starts empty.
 */
function draw(question: Question): void {
  keep();
  const next = question.challenge;
  // Another decision than the one shown: nothing decides it until it has been in front a moment.
  if (decision(next) !== decision(challenge)) rearm();
  if (!challenge || !next || next.subject !== challenge.subject || next.recipient !== challenge.recipient
      || next.reason !== challenge.reason) {
    typed.password = typed.passphrase = typed.key = "";
    username.value = secret.value = "";
  }
  // A key file still being read belongs to the question it was chosen for: another one shown now
  // (any change of id or generation) voids it.
  if (next !== challenge) keySelection += 1;
  challenge = next;
  const elsewhere = $('[data-testid="elsewhere"]');
  elsewhere.hidden = !question.elsewhere;
  elsewhere.textContent = question.elsewhere ? message(question.elsewhere === "insecure" ? "signinInsecure"
    : question.elsewhere === "unknown" ? "signinRecipientUnknown" : "signinElsewhere") : "";
  if (!offers(KEY)) { typed.key = ""; typed.passphrase = ""; }
  if (!offers(PASSWORD)) typed.password = "";
  chooseMode();
  $('[data-testid="title"]').textContent = message(identityQuestion() ? "signinTitleIdentity" : "signinTitle");
  document.title = $('[data-testid="title"]').textContent ?? "";
  // Server-supplied facts are text, set as text: never markup. The server DownloadPulse signs in to
  // with what is typed here (core's canonical recipient), always; credentials for it, not DownloadPulse's.
  if (question.download !== undefined) {
    const download = $('[data-testid="download"]');
    download.hidden = !question.download;
    download.textContent = question.download ? message("signinDownload", [question.download]) : "";
  }
  const authority = $('[data-testid="authority"]');
  authority.hidden = !challenge?.recipient;
  authority.textContent = challenge?.recipient ? message("signinSignInTo", [challenge.recipient]) : "";
  $('[data-testid="recipient-note"]').hidden = !challenge?.recipient || mode === "identity";
  const identity = $('[data-testid="identity"]');
  identity.hidden = !identityQuestion();
  $('[data-testid="host"]').textContent = fact("server_host");
  $('[data-testid="algorithm"]').textContent = identityQuestion() ? message("signinFingerprintOf", [fact("server_identity_algorithm").toUpperCase()]) : "";
  $('[data-testid="fingerprint"]').textContent = fact("server_identity_fingerprint");
  const fields = Boolean(challenge) && mode !== "identity";
  $('[data-testid="held"]').hidden = !(challenge && mode === "identity");
  $('[data-testid="username-field"]').hidden = $('[data-testid="secret-field"]').hidden = !fields;
  $('[data-testid="secret-label"]').textContent = message(mode === "key" ? "signinPassphrase" : "signinPassword");
  secret.value = mode === "key" ? typed.passphrase : typed.password;
  secret.required = mode === "key" ? required(KEY, "passphrase") : required(PASSWORD, "password");
  keyButton.hidden = !(challenge && offers(KEY));
  keyButton.textContent = message(typed.key ? "signinKeyReplace" : "signinKeySelect");
  keyButton.classList.toggle("is-selected", Boolean(typed.key));
  keyButton.setAttribute("aria-pressed", String(Boolean(typed.key)));
  // Answered in DownloadPulse: shown, never answered here.
  go.hidden = cancel.hidden = !challenge;
  update();
}

/** The app's own local check of a key file (ui-auth-required.js): a recognised private-key shape, never sent otherwise. */
function looksLikeKey(value: string): boolean {
  const source = value.trim();
  const pairs: [string, string][] = [
    ["-----BEGIN OPENSSH PRIVATE KEY-----", "-----END OPENSSH PRIVATE KEY-----"],
    ["-----BEGIN RSA PRIVATE KEY-----", "-----END RSA PRIVATE KEY-----"],
    ["-----BEGIN EC PRIVATE KEY-----", "-----END EC PRIVATE KEY-----"],
    ["-----BEGIN DSA PRIVATE KEY-----", "-----END DSA PRIVATE KEY-----"],
    ["-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"],
    ["-----BEGIN ENCRYPTED PRIVATE KEY-----", "-----END ENCRYPTED PRIVATE KEY-----"],
    ["---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----", "---- END SSH2 ENCRYPTED PRIVATE KEY ----"],
  ];
  if (pairs.some(([begin, end]) => source.includes(begin) && source.includes(end))) return true;
  return /^PuTTY-User-Key-File-[23]:/m.test(source) && /^Private-Lines:\s*\d+/m.test(source) && /^Private-MAC:/m.test(source);
}

async function takeKey(): Promise<void> {
  const file = keyInput.files?.[0];
  keyInput.value = "";
  if (!file || busy) return;
  // This selection, for this question: anything after the read is adopted only while both still hold.
  const ticket = ++keySelection, asked = challenge;
  let problem = "";
  let material = "";
  if (!(file.size > 0)) problem = "signinKeyEmpty";
  else if (file.size > MAX_KEY_BYTES) problem = "signinKeyTooLarge";
  else {
    try {
      material = await file.text();
      if (!looksLikeKey(material)) problem = "signinKeyInvalid";
    } catch {
      problem = "signinKeyUnreadable";
    }
  }
  // Superseded while it was read -- another selection, another question shown, the window sending or
  // gone: the result is dropped, neither adopted nor reported.
  if (ticket !== keySelection || challenge !== asked || busy) {
    material = "";
    return;
  }
  // A failed replacement never replaces the key already selected.
  if (problem) {
    error(problem);
    return;
  }
  keep();
  typed.key = material;
  // A key replaces the password (Password becomes Passphrase), as in the app's dialog.
  typed.password = "";
  if (mode === "password") secret.value = "";
  error("");
  draw({challenge, elsewhere: "", appearance: null});
  secret.focus();
}

function invalid(): string {
  if (mode === "identity") return "";
  if (required(mode === "key" ? KEY : PASSWORD, "username") && !username.value.trim()) return "signinUsernameRequired";
  if (mode === "key") return typed.key ? "" : "signinKeyMissing";
  return required(PASSWORD, "password") && !secret.value ? "signinPasswordRequired" : "";
}

async function answer(action: "answer" | "cancel"): Promise<void> {
  // Only the decision the window was armed for, and shown for that moment: never one drawn since.
  if (busy || !challenge || !armed || armedFor !== decision(challenge)) return;
  keep();
  const problem = action === "answer" ? invalid() : "";
  if (problem) {
    error(problem);
    return;
  }
  const method = mode === "identity" ? IDENTITY : mode === "key" ? KEY : PASSWORD;
  const fields: Record<string, string> = mode === "identity" ? {} : mode === "key"
    ? {username: username.value, private_key: typed.key, ...(typed.passphrase ? {passphrase: typed.passphrase} : {})}
    : {username: username.value, password: typed.password};
  busy = true;
  // A key file still being read was not part of this answer: it never lands afterwards.
  keySelection += 1;
  error("");
  update();
  // The exact question shown: the background sends nothing under any other.
  const shown = {id: challenge.id, generation: challenge.generation, fingerprint: fact("server_identity_fingerprint"),
    binding: challenge.binding};
  const reply = await chrome.runtime.sendMessage({type: "dp-signin-answer", id,
    answer: action === "answer" ? {action, method, fields, shown} : {action}}).catch(() => undefined) as
    {outcome?: string; question?: Question} | undefined;
  for (const name of Object.keys(fields)) fields[name] = "";
  const outcome = reply?.outcome ?? "failed";
  // Answered (or removed): the background closes this window.
  if (outcome === "done") return;
  busy = false;
  if (reply?.question) draw(reply.question);
  error(outcome === "elsewhere" || outcome === "insecure" ? "" : ERRORS[outcome] ?? "signinNotSent");
  update();
}

async function start(): Promise<void> {
  localize(document);
  const question = await chrome.runtime.sendMessage({type: "dp-signin-get", id}) as Question | null;
  if (!question) {
    window.close();
    return;
  }
  drawSentTo($('[data-testid="to"]'), question.to, question.toLook);
  draw(question);
  chrome.runtime.onMessage.addListener((update_: {type?: string; id?: string; question?: Question}) => {
    // DownloadPulse asks again (answered or refused elsewhere): shown as it is now, what still applies kept.
    if (update_?.type === "dp-signin-update" && update_.id === id && update_.question && !busy) {
      draw(update_.question);
      error("signinChanged");
    }
  });
  go.addEventListener("click", (event) => { if (event.isTrusted) void answer("answer"); });
  cancel.addEventListener("click", (event) => { if (event.isTrusted) void answer("cancel"); });
  closer.addEventListener("click", () => window.close());
  keyButton.addEventListener("click", () => { if (!busy) keyInput.click(); });
  keyInput.addEventListener("change", () => void takeKey());
  $<HTMLFormElement>('[data-testid="form"]').addEventListener("submit", (event) => {
    event.preventDefault();
    if (armed) void answer("answer");
  });
  addEventListener("keydown", (event) => { if (event.key === "Escape" && !busy) window.close(); });
  addEventListener("pagehide", () => {
    keySelection += 1;
    typed.password = typed.passphrase = typed.key = "";
    secret.value = username.value = "";
  });
  // Nothing decides until it has been in front a moment (and again for each new decision); it starts on Close.
  rearm = armWhileInFront((ready) => { armed = ready; armedFor = ready ? decision(challenge) : ""; update(); });
  closer.focus();
  // Drawn as DP's own modal, in the theme of the server it is on, and sized to what it shows.
  await presentWindow(question.appearance);
}

void start();
