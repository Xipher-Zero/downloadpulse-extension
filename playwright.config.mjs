// SPDX-License-Identifier: GPL-2.0-or-later
// Every test launches its own Chromium and profile, and its own fake DownloadPulse on its worker's
// port (test/e2e/local.mjs), so tests run in parallel, each file's tests spread over the workers.
// Workers: DP_TEST_WORKERS, else half the CPUs (each test is one browser plus its fakes; some
// tests time a person's pauses and moves, which a starved CPU would stretch).
import { defineConfig } from "@playwright/test";
import { availableParallelism } from "node:os";

export default defineConfig({
  testDir: "test",
  testMatch: /(smoke|e2e)\/.*\.spec\.mjs/,
  globalSetup: "./test/global-setup.mjs",
  fullyParallel: true,
  workers: Number(process.env.DP_TEST_WORKERS) || Math.max(1, Math.floor(availableParallelism() / 2)),
  retries: 0,
  timeout: 45_000,
  reporter: [["line"]],
});
