// SPDX-License-Identifier: GPL-2.0-or-later
// A playlist's choice of videos (background/choose.ts, B3-3): DownloadPulse's own Select entries in its
// small window. Every video is selected to start, as there; Confirm chooses the selected ones (at least
// one); Cancel Transfer removes the download; Close and Escape decide nothing (the download keeps
// waiting, and its row opens this again). It opens by itself, so it starts on Close, and Confirm and
// Cancel Transfer answer only once it has been in front a moment (armed.ts, the confirm window's rule). Where DownloadPulse says this browser may not answer (someone
// else also needs the download, or the person's role may not choose files), it says to choose there.

import type {Appearance} from "../shared/appearance";
import {localize, message} from "../shared/i18n";
import type {Selection} from "../shared/server";
import {armWhileInFront} from "./armed";
import {presentWindow} from "./fit";
import {drawSentTo} from "./sent-to";

interface Question { selection: Selection; appearance: Appearance | null; to?: string; toLook?: Appearance | null }

const id = new URLSearchParams(location.search).get("id") ?? "";
const $ = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
const confirm = $<HTMLButtonElement>('[data-action="confirm"]');
const cancel = $<HTMLButtonElement>('[data-action="cancel"]');
const closer = $<HTMLButtonElement>('[data-action="close"]');
const toggle = $<HTMLButtonElement>('[data-action="toggle"]');
const ERRORS: Record<string, string> = {
  selection_elsewhere: "chooseElsewhere", client_job_limit: "chooseLimit", selection_refused: "chooseRefused",
  not_connected: "sendNotConnected", job_withdrawn: "chooseGone",
};
let busy = false;
let armed = false;

const boxes = (): HTMLInputElement[] => [...document.querySelectorAll<HTMLInputElement>('[data-testid="entries"] input')];
const chosen = (): string[] => boxes().filter((box) => box.checked).map((box) => box.value);

function update(): void {
  const all = boxes();
  const count = chosen().length;
  $('[data-testid="count"]').textContent = message("chooseCount", [String(count), String(all.length)]);
  toggle.textContent = message(count === all.length ? "chooseDeselectAll" : "chooseSelectAll");
  confirm.disabled = busy || !armed || count === 0;
  cancel.disabled = busy || !armed;
}

async function answer(action: "confirm" | "cancel"): Promise<void> {
  if (busy) return;
  busy = true;
  confirm.disabled = cancel.disabled = true;
  const error = $('[data-testid="error"]');
  error.hidden = true;
  const reply = await chrome.runtime.sendMessage({type: "dp-choose-answer", id,
    answer: action === "confirm" ? {action, entryIds: chosen()} : {action}}) as {outcome?: string} | undefined;
  const outcome = reply?.outcome ?? "failed";
  // Decided: the background closes this window.
  if (outcome === "chosen" || outcome === "cancelled" || outcome === "selection_not_pending") return;
  busy = false;
  error.textContent = message(ERRORS[outcome] ?? "chooseFailed");
  error.hidden = false;
  update();
}

function entry(item: Selection["entries"][number], checked: boolean): HTMLLIElement {
  const row = document.createElement("li");
  const label = document.createElement("label");
  label.className = "dp-choose__entry";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.value = item.entry_id;
  box.checked = checked;
  const name = document.createElement("span");
  name.className = "dp-choose__name";
  name.textContent = item.name;
  label.title = item.name;
  label.append(box, name);
  row.append(label);
  return row;
}

async function start(): Promise<void> {
  localize(document);
  const question = await chrome.runtime.sendMessage({type: "dp-choose-get", id}) as Question | null;
  if (!question) {
    window.close();
    return;
  }
  const {selection} = question;
  drawSentTo($('[data-testid="to"]'), question.to, question.toLook);
  const playlist = $('[data-testid="playlist"]');
  playlist.textContent = selection.title ?? "";
  playlist.title = selection.title ?? "";
  const list = $('[data-testid="entries"]');
  // Every video selected to start, as DownloadPulse's own dialog starts.
  const preselected = new Set(selection.selected_entry_ids.length ? selection.selected_entry_ids
    : selection.entries.map((item) => item.entry_id));
  list.append(...selection.entries.map((item) => entry(item, preselected.has(item.entry_id))));
  const truncated = $('[data-testid="truncated"]');
  truncated.hidden = !selection.source_truncated;
  truncated.textContent = message("chooseTruncated", [String(selection.entries.length)]);
  $('[data-testid="hint"]').textContent = message(selection.decidable ? "chooseHint" : "chooseElsewhere");
  if (!selection.decidable) {
    // Chosen in DownloadPulse: shown, never answered here.
    for (const box of boxes()) box.disabled = true;
    $('[data-testid="head"]').querySelector("button")!.hidden = true;
    confirm.hidden = cancel.hidden = true;
  }
  update();
  list.addEventListener("change", update);
  toggle.addEventListener("click", () => {
    const every = chosen().length !== boxes().length;
    for (const box of boxes()) box.checked = every;
    update();
  });
  confirm.addEventListener("click", (event) => { if (event.isTrusted) void answer("confirm"); });
  cancel.addEventListener("click", (event) => { if (event.isTrusted) void answer("cancel"); });
  closer.addEventListener("click", () => window.close());
  addEventListener("keydown", (event) => { if (event.key === "Escape") window.close(); });
  // Opened by itself: nothing decides until it has been in front a moment, and it starts on Close.
  armWhileInFront((ready) => { armed = ready; update(); });
  closer.focus();
  // Drawn as DP's own modal, in the theme of the server it is on, and sized to what it shows.
  await presentWindow(question.appearance);
}

void start();
