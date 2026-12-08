// SPDX-License-Identifier: GPL-2.0-or-later
// Once per run, before any worker starts: the confirm-everywhere test build (dist/test-confirm,
// scripts/build.mjs) that confirm-window.spec.mjs loads. Built here, not in that spec's beforeAll,
// because a build first removes its output: on several workers one would remove it under another.
import {execFileSync} from "node:child_process";

export default function globalSetup() {
  execFileSync(process.execPath, ["scripts/build.mjs"], {env: {...process.env, DP_CONFIRM_EVERYWHERE: "1"}, stdio: "ignore"});
}
