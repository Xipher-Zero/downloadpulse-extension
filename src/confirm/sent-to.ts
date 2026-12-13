// SPDX-License-Identifier: GPL-2.0-or-later
// The confirm windows' destination line (operator, 2026-12-12): "Send to: [the server's icon] its
// name", only with two or more servers (as before). The icon is the popup's own (shared/server-icon.ts),
// in that server's reported appearance; a server that has said none shows its name alone.

import type {Appearance} from "../shared/appearance";
import {message} from "../shared/i18n";
import {themedServerIcon} from "../shared/server-icon";

export function drawSentTo(line: HTMLElement, name: string | undefined, look: Appearance | null | undefined): void {
  line.hidden = !name;
  line.replaceChildren();
  if (!name) return;
  const label = document.createElement("span");
  label.className = "dp-sent-to__label";
  label.textContent = message("confirmSentTo");
  // The build inlines DownloadPulse's mark into the page, unrendered, for exactly this.
  const mark = document.querySelector<HTMLTemplateElement>("template[data-logo-source]")?.content
    .querySelector<SVGSVGElement>("svg.dp-brand__logo");
  const icon = look && mark ? themedServerIcon(mark, look) : null;
  const who = document.createElement("span");
  who.className = "dp-server-name";
  who.textContent = name;
  line.append(label, ...(icon ? [icon] : []), who);
}
