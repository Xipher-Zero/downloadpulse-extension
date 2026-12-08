// SPDX-License-Identifier: GPL-2.0-or-later
// 1.0.12: a download's control follows DownloadPulse's own facts -- Stop where a Pause would
// discard its progress, Restart where a paused one's Resume starts over -- and an older
// DownloadPulse, which says neither, keeps Pause and Resume.
import {test} from "node:test";
import assert from "node:assert/strict";
import {jobControl} from "../../src/shared/job-control";
import type {Job} from "../../src/shared/server";

const job = (fields: Partial<Job>): Job => ({
  id: "j", cursor: 1, submitted_at: null, display_name: "video", source: {}, phase: "processing",
  reason: "downloading", actionability: "wait", paused_by: null, progress: null, estimate: null, ...fields,
});

test("Stop where DownloadPulse says a Pause discards the progress, Pause otherwise", () => {
  assert.equal(jobControl(job({pause_discards_progress: true})), "stop");
  assert.equal(jobControl(job({pause_discards_progress: false})), "pause");
  assert.equal(jobControl(job({phase: "queued", reason: null, pause_discards_progress: true})), "stop");
});

test("Restart where a paused download's Resume starts over, Resume otherwise", () => {
  assert.equal(jobControl(job({reason: "paused", paused_by: "client", resume_restarts: true})), "restart");
  assert.equal(jobControl(job({reason: "paused", paused_by: "operator", resume_restarts: false})), "resume");
  // Paused, a stale Stop fact never turns Resume into Stop.
  assert.equal(jobControl(job({reason: "paused", paused_by: "client", pause_discards_progress: true})), "resume");
  // Everything paused at once is not this browser's to lift.
  assert.equal(jobControl(job({reason: "paused", paused_by: "administrator", resume_restarts: true})), null);
});

test("an older DownloadPulse, without either fact, keeps Pause and Resume", () => {
  assert.equal(jobControl(job({})), "pause");
  assert.equal(jobControl(job({reason: "paused", paused_by: "client"})), "resume");
});
