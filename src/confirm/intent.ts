// SPDX-License-Identifier: GPL-2.0-or-later
// DownloadPulse's own window asking what sending links means (background/intent.ts): for each link
// that opens one video inside its playlist, Single video (the default) or Entire playlist; then,
// where the send has more than one item or acquires a playlist, Grouped transfer (the default) or
// Individual transfers, revealed in place when a choice makes it apply. Only Add Downloads sends;
// Cancel, Escape and closing the window send nothing.

import type {Appearance} from "../shared/appearance";
import {localize, message} from "../shared/i18n";
import {presentWindow} from "./fit";

interface Question { links: string[]; intent: {members: number; scoped: number[]; collections: number[]}; to?: string;
  appearance?: Appearance | null }

const id = new URLSearchParams(location.search).get("id") ?? "";
const add = document.querySelector<HTMLButtonElement>('[data-action="add"]')!;
const cancel = document.querySelector<HTMLButtonElement>('[data-action="cancel"]')!;
let answered = false;
let sequence = 0;

async function reply(answer: unknown): Promise<void> {
  if (answered) return;
  answered = true;
  add.disabled = cancel.disabled = true;
  // The background closes this window once it has the answer.
  await chrome.runtime.sendMessage({type: "dp-intent-answer", id, answer});
  window.close();
}

/** A radio group of described choices: each one clickable unit, its radio beside its title and hint. */
function choices(group: HTMLElement, label: string, options: Array<{value: string; title: string; hint: string}>,
                 chosen: string): HTMLElement {
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", message(label));
  group.classList.add("dp-intent__choices");
  const name = `dp-intent-${sequence += 1}`;
  for (const option of options) {
    const unit = document.createElement("label");
    unit.className = "dp-intent__choice";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = name;
    radio.value = option.value;
    radio.checked = option.value === chosen;
    const text = document.createElement("span");
    text.className = "dp-intent__text";
    const title = document.createElement("span");
    title.className = "dp-intent__title";
    title.textContent = message(option.title);
    const hint = document.createElement("span");
    hint.className = "dp-intent__hint";
    hint.textContent = message(option.hint);
    text.append(title, hint);
    unit.append(radio, text);
    group.append(unit);
  }
  return group;
}

const chosenIn = (group: HTMLElement): string => group.querySelector<HTMLInputElement>("input:checked")?.value ?? "";

/** Shown or put away in place; moved only where the person has not asked for less motion. */
function disclose(section: HTMLElement, shown: boolean): void {
  if (section.hidden === !shown) return;
  section.hidden = !shown;
  if (shown && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    section.animate([{opacity: 0, transform: "translateY(-4px)"}, {opacity: 1, transform: "none"}],
      {duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)"});
  }
}

async function start(): Promise<void> {
  localize(document);
  const question = await chrome.runtime.sendMessage({type: "dp-intent-get", id}) as Question | null;
  if (!question) {
    window.close();
    return;
  }
  // While the person decides, this window keeps the background awake to receive the answer.
  setInterval(() => void chrome.runtime.sendMessage({type: "dp-intent-alive", id}).catch(() => undefined), 20_000);
  const to = document.querySelector<HTMLElement>('[data-testid="to"]')!;
  to.hidden = !question.to;
  if (question.to) to.textContent = message("confirmTo", [question.to]);
  const {links, intent} = question;
  const questions = document.querySelector<HTMLElement>('[data-testid="questions"]')!;
  const address = (link: string): HTMLElement => {
    const code = document.createElement("code");
    code.className = "dp-intent__link";
    code.dir = "ltr";                     // the link reads as itself in a right-to-left window
    code.textContent = link;
    return code;
  };
  const line = (key: string, substitutions?: string[]): HTMLElement => {
    const paragraph = document.createElement("p");
    paragraph.textContent = message(key, substitutions);
    return paragraph;
  };
  const scoped: Array<{link: string; group: HTMLElement}> = [];
  for (const index of intent.scoped) {
    const link = links[index]!;
    const section = document.createElement("section");
    section.className = "dp-intent__section";
    section.dataset["testid"] = "scope";
    const group = choices(document.createElement("div"), "intentScopeLabel", [
      {value: "item", title: "intentSingleVideo", hint: "intentSingleVideoHint"},
      {value: "collection", title: "intentEntirePlaylist", hint: "intentEntirePlaylistHint"},
    ], "item");
    section.append(line("intentVideoInPlaylist"), address(link), group);
    questions.append(section);
    scoped.push({link, group});
  }
  for (const index of intent.collections) {
    const section = document.createElement("section");
    section.className = "dp-intent__section";
    section.append(line("intentPlaylist"), address(links[index]!));
    questions.append(section);
  }
  questions.hidden = questions.childElementCount === 0;
  // Every item a video (a playlist, or a video in one): the hint says "video".
  const videoOnly = intent.scoped.length + intent.collections.length >= intent.members;
  const grouping = document.querySelector<HTMLElement>('[data-testid="grouping"]')!;
  const groupingChoices = choices(document.querySelector<HTMLElement>('[data-testid="grouping-choices"]')!,
    "intentGroupingLabel", [
      {value: "grouped", title: "intentGrouped", hint: "intentGroupedHint"},
      {value: "individual", title: "intentIndividual", hint: videoOnly ? "intentIndividualHintVideo" : "intentIndividualHint"},
    ], "grouped");
  document.querySelector<HTMLElement>('[data-testid="members"]')!.textContent = intent.members > 1
    ? message("intentMembers", [String(intent.members)]) : message("intentGroupingPlaylist");
  const applies = (): boolean => intent.members > 1 || intent.collections.length > 0
    || scoped.some(({group}) => chosenIn(group) === "collection");
  grouping.hidden = !applies();
  questions.addEventListener("change", () => disclose(grouping, applies()));
  add.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    const scopes = Object.fromEntries(scoped.map(({link, group}) => [link, chosenIn(group) || "item"]));
    void reply({scopes, grouping: applies() ? chosenIn(groupingChoices) || "grouped" : "grouped"});
  });
  cancel.addEventListener("click", () => void reply(null));
  addEventListener("keydown", (event) => { if (event.key === "Escape") void reply(null); });
  (document.querySelector<HTMLInputElement>("input:checked") ?? add).focus();
  // Drawn as DP's own modal, in the theme of the server it sends to, and sized to what it shows.
  await presentWindow(question.appearance);
}

void start();
