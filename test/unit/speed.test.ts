// SPDX-License-Identifier: GPL-2.0-or-later
// 1.0.13: a download's speed is DownloadPulse's figure (``bytes_per_second``), written as its
// Downloads row writes it (app.js ``fmtSpeed``); an older DownloadPulse, without it, adds nothing.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {jobSpeed, jobSpeedSlot} from "../../src/shared/speed";
import type {Job} from "../../src/shared/server";

const job = (fields: Partial<Job>): Job => ({
  id: "j", cursor: 1, submitted_at: null, display_name: "archive.zip", source: {}, phase: "processing",
  reason: "downloading", actionability: "wait", paused_by: null, progress: null, estimate: null, ...fields,
});

/** chrome.i18n.getMessage over a _locales catalog: its $VALUE$ filled from the substitution. */
function catalog(folder: string) {
  const messages = JSON.parse(readFileSync(`_locales/${folder}/messages.json`, "utf8")) as Record<string, {message: string}>;
  return (key: string, substitutions?: string[]) => messages[key]!.message.replace("$VALUE$", substitutions?.[0] ?? "");
}
const en = catalog("en");
const speed = (bytes_per_second: number | null | undefined, locale = "en", say = en) =>
  jobSpeed(job(bytes_per_second === undefined ? {} : {bytes_per_second}), locale, say);

test("two decimals in KB/s, MB/s, GB/s and TB/s, the next unit from 100", () => {
  assert.equal(speed(1024), "1.00 KB/s");
  assert.equal(speed(1536), "1.50 KB/s");
  assert.equal(speed(12.34 * 1024 * 1024), "12.34 MB/s");
  assert.equal(speed(99.99 * 1024 * 1024), "99.99 MB/s");
  // 99.996 MB/s rounds to 100.00: it is written in the next unit, as DownloadPulse writes it.
  assert.equal(speed(99.996 * 1024 * 1024), "0.10 GB/s");
  assert.equal(speed(150 * 1024 * 1024), "0.15 GB/s");
  assert.equal(speed(100 * 1024), "0.10 MB/s");
  assert.equal(speed(2 * 1024 ** 4), "2.00 TB/s");
  // TB/s is the largest: it keeps counting there.
  assert.equal(speed(150 * 1024 ** 4), "150.00 TB/s");
});

test("a measured 0 is DownloadPulse's 0, and below 1 KB/s says so", () => {
  assert.equal(speed(0), "0 KB/s");
  assert.equal(speed(1), "<1 KB/s");
  assert.equal(speed(1023), "<1 KB/s");
});

test("no figure, or an older DownloadPulse without the field: nothing, the row as before", () => {
  assert.equal(speed(undefined), "");
  assert.equal(speed(null), "");
  assert.equal(speed(-1), "");
  assert.equal(speed(Number.NaN), "");
});

test("in the browser's language: its decimal mark and DownloadPulse's own words", () => {
  assert.equal(speed(12.34 * 1024 * 1024, "de", catalog("de")), "12,34 MB/s");
  assert.equal(speed(12.34 * 1024 * 1024, "fr", catalog("fr")), "12,34 MB/s");
  assert.equal(speed(10, "fr", catalog("fr")), "moins de 1 KB/s");
  // Never grouped: four figures do not occur, but TB/s may count past them.
  assert.equal(speed(1234 * 1024 ** 4, "en"), "1234.00 TB/s");
});

test("the slot: shown while downloading whenever DownloadPulse says the field, \"—\" without a figure, room for its widest", () => {
  const MB = 1024 * 1024;
  assert.deepEqual(jobSpeedSlot(job({bytes_per_second: Math.round(12.34 * MB)}), "en", en),
    {text: "12.34 MB/s", wide: "99.99 MB/s", below: "<1 KB/s"});
  // No figure now: DownloadPulse's own "—", in the same slot.
  assert.equal(jobSpeedSlot(job({bytes_per_second: null}), "en", en)?.text, "—");
  // Each language keeps room for its own words.
  assert.deepEqual(jobSpeedSlot(job({bytes_per_second: null}), "fr", catalog("fr")),
    {text: "—", wide: "99,99\u00a0MB/s", below: "moins de 1\u00a0KB/s"});
  // An older DownloadPulse (no field), or not downloading: no slot, the row as before.
  assert.equal(jobSpeedSlot(job({}), "en", en), null);
  assert.equal(jobSpeedSlot(job({reason: "paused", bytes_per_second: null}), "en", en), null);
});
