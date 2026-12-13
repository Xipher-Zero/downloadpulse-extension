// SPDX-License-Identifier: GPL-2.0-or-later
// DownloadPulse's own window asking whether to send what a page's button was pressed for
// (1.0.8, WS-A3; background/confirm.ts): the site, the links, Send and Cancel. Only Send here
// sends; closing the window sends nothing.

import type {Appearance} from "../shared/appearance";
import {localize, message} from "../shared/i18n";
import {armWhileInFront} from "./armed";
import {presentWindow} from "./fit";
import {drawSentTo} from "./sent-to";

const id = new URLSearchParams(location.search).get("id") ?? "";
const send = document.querySelector<HTMLButtonElement>('[data-action="send"]')!;
const cancel = document.querySelector<HTMLButtonElement>('[data-action="cancel"]')!;
let answered = false;
async function reply(yes: boolean): Promise<void> {
  if (answered) return;
  answered = true;
  send.disabled = cancel.disabled = true;
  // The background closes this window once it has the answer.
  await chrome.runtime.sendMessage({type: "dp-confirm-answer", id, send: yes});
  window.close();
}

async function start(): Promise<void> {
  localize(document);
  const question = await chrome.runtime.sendMessage({type: "dp-confirm-get", id}) as
    {kind: string; site: string; links: string[]; to?: string; appearance?: Appearance | null; toLook?: Appearance | null} | null;
  if (!question) {
    window.close();
    return;
  }
  document.querySelector('[data-testid="site"]')!.textContent = message("confirmFrom", [question.site]);
  document.querySelector('[data-testid="count"]')!.textContent = message("confirmLinks", [String(question.links.length)]);
  // Two or more servers (WS-X1): the one it goes to.
  drawSentTo(document.querySelector<HTMLElement>('[data-testid="to"]')!, question.to, question.toLook);
  const list = document.querySelector('[data-testid="links"]')!;
  for (const link of question.links) {
    const item = document.createElement("li");
    item.textContent = link;
    list.append(item);
  }
  send.addEventListener("click", (event) => { if (event.isTrusted) void reply(true); });
  cancel.addEventListener("click", () => void reply(false));
  addEventListener("keydown", (event) => { if (event.key === "Escape") void reply(false); });
  // Send answers only once the window has been in front a moment (armed.ts), again each time it returns.
  armWhileInFront((ready) => { send.disabled = !ready; });
  cancel.focus();
  // Drawn as DP's own modal, in the theme of the server it would go to, and sized to what it shows.
  await presentWindow(question.appearance);
}

void start();
