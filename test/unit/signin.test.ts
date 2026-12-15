// SPDX-License-Identifier: GPL-2.0-or-later
// 1.0.16 (WS2.1): a sign-in travels only over HTTPS, or to DownloadPulse on this computer once it has
// proven, now, that it issued this browser's token. Never over plain HTTP on a network -- not even a
// private one the token itself may cross -- and nothing at all is sent where it may not go.
import {test} from "node:test";
import assert from "node:assert/strict";
import {answerInput, signInMaySend, type InputChallenge} from "../../src/shared/server";

const CHALLENGE: InputChallenge = {id: "ch-1", generation: 1, subject: "s", reason: "auth_required", authority: "",
  methods: [{method: "username_password", fields: [{name: "username", required: true}, {name: "password", required: true}]}],
  facts: [], recipient: "https://files.example.com", binding: ""};

async function counting<T>(run: () => Promise<T>): Promise<{value: T; asked: string[]}> {
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response("{}", {status: 404});
  };
  try {
    return {value: await run(), asked};
  } finally {
    globalThis.fetch = real;
  }
}

test("HTTPS may carry a sign-in; plain HTTP on a network never does, private or public", async () => {
  assert.equal(await signInMaySend("https://dp.example.com", "dp_fake-token"), true);
  for (const origin of ["http://192.168.1.20:8095", "http://10.0.0.5:8095", "http://dp.example.com", "http://dp.example.com:8095",
    "not an origin"]) {
    const {value, asked} = await counting(() => signInMaySend(origin, "dp_fake-token"));
    assert.equal(value, false, origin);
    assert.deepEqual(asked, [], origin);
  }
});

test("DownloadPulse on this computer that cannot prove itself is not sent a sign-in", async () => {
  // No identity known for it (here, no browser storage at all): unproven, so refused.
  const {value} = await counting(() => signInMaySend("http://127.0.0.1:8095", "dp_fake-token"));
  assert.equal(value, false);
});

test("an answer that may not travel is never sent: no request carries it", async () => {
  for (const origin of ["http://192.168.1.20:8095", "http://dp.example.com", "http://127.0.0.1:8095"]) {
    const {value, asked} = await counting(() => answerInput(origin, "dp_fake-token", "job_1", CHALLENGE, "username_password",
      {username: "provider-user-sentinel", password: "provider-password-sentinel"}));
    assert.equal(value, "insecure", origin);
    assert.ok(!asked.some((url) => url.includes("/input")), origin);
  }
});
