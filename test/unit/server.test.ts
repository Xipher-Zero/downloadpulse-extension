// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from "node:test";
import assert from "node:assert/strict";
import {isLocal, isPrivateHost, readSession, readTelemetry, ServerError, serverAddress, signInMayTravel, startPairing, submitJob} from "../../src/shared/server";

const addr = (input: string) => {
  const found = serverAddress(input);
  return found && [found.origin, found.transport];
};

test("no silent downgrade: an address without a scheme is HTTPS, except this computer's (store review)", () => {
  assert.deepEqual(addr("dp.example.com/some/path?q=1"), ["https://dp.example.com", "https"]);
  assert.deepEqual(addr("nas.local:8095"), ["https://nas.local:8095", "https"]);
  assert.deepEqual(addr("192.168.1.20:8095"), ["https://192.168.1.20:8095", "https"]);
  assert.deepEqual(addr("localhost:8095"), ["http://localhost:8095", "local"]);
  assert.deepEqual(addr("127.0.0.1:8095"), ["http://127.0.0.1:8095", "local"]);
  assert.equal(serverAddress("192.168.1.20:8095")!.schemeGiven, false);
});

test("plain HTTP: this computer; a private network only as a choice (lan-http); never the internet", () => {
  assert.deepEqual(addr("http://127.0.0.1:8095/"), ["http://127.0.0.1:8095", "local"]);
  for (const host of ["192.168.1.20:8095", "10.0.0.5", "172.16.4.1", "172.31.9.9", "169.254.1.1", "nas", "nas.local", "box.lan",
    "dp.home.arpa", "[fd12:3456::1]", "[fe80::1]"]) {
    assert.equal(serverAddress(`http://${host}`)!.transport, "lan-http", host);
  }
  for (const host of ["dp.example.com", "8.8.8.8", "172.32.0.1", "11.0.0.1", "[2001:db8::1]"]) {
    assert.equal(serverAddress(`http://${host}`)!.transport, "public-http", host);
  }
  assert.equal(serverAddress("https://192.168.1.20")!.transport, "https");
});

test("only http(s), no credentials, nothing empty", () => {
  for (const input of ["ftp://dp.example.com", "javascript:alert(1)", "https://user:pass@dp.example.com", "   "]) {
    assert.equal(serverAddress(input), null, input);
  }
});

test("private hosts", () => {
  for (const host of ["10.1.2.3", "192.168.0.1", "172.20.0.1", "169.254.0.1", "printer", "nas.local", "fd00::1", "fe80::2"]) {
    assert.equal(isPrivateHost(host), true, host);
  }
  // Tailscale's addresses and names are the person's network (operator, 2026-11-19); the range's neighbours aren't.
  for (const host of ["100.64.0.1", "100.101.102.103", "100.127.255.254", "nas.tailnet-1234.ts.net"]) {
    assert.equal(isPrivateHost(host), true, host);
  }
  for (const host of ["example.com", "1.1.1.1", "172.15.0.1", "192.169.0.1", "2001:db8::1", "100.63.255.255", "100.128.0.1",
    "ts.net.example.com"]) {
    assert.equal(isPrivateHost(host), false, host);
  }
});

test("DownloadPulse on this computer is any loopback origin, whatever its port; anything else is a server", () => {
  for (const origin of ["http://127.0.0.1:8095", "http://localhost:8095", "http://localhost:33381", "http://[::1]:9000",
    "http://127.0.0.2:8095", "http://127.255.0.9"]) {
    assert.equal(isLocal(origin), true, origin);
  }
  for (const origin of ["https://downloadpulse.example.com", "http://192.168.1.20:8095", "http://127.0.0.1.example.com", "not a url"]) {
    assert.equal(isLocal(origin), false, origin);
  }
});

test("no request ever goes over plain HTTP across the internet, whatever asks (the request helper's guard)", async () => {
  // Refused before fetching: an unreachable host would otherwise fail as "unreachable", not "insecure_refused".
  await assert.rejects(readSession("http://203.0.113.9:8095", "dp_key"),
    (error: unknown) => error instanceof ServerError && error.failure === "insecure_refused");
});

test("a video's sign-in travels only over HTTPS or to this computer, never plain HTTP on a network (review)", () => {
  for (const origin of ["https://dp.example.com", "https://192.168.1.20:8443", "http://127.0.0.1:8095", "http://localhost:8095"]) {
    assert.equal(signInMayTravel(origin), true, origin);
  }
  for (const origin of ["http://192.168.1.20:8095", "http://10.0.0.5", "http://nas.home.example.com", "http://203.0.113.9:8095", "not a url"]) {
    assert.equal(signInMayTravel(origin), false, origin);
  }
});

test("starting a pairing: a new DownloadPulse whose setup is unfinished is named so; other refusals stay what they were", async () => {
  const real = globalThis.fetch;
  const answering = (status: number, body: unknown) => {
    globalThis.fetch = async () => new Response(typeof body === "string" ? body : JSON.stringify(body),
      {status, headers: {"Content-Type": "application/json"}});
  };
  const fails = (failure: string) => (error: unknown) => error instanceof ServerError && error.failure === failure;
  try {
    answering(409, {detail: "Finish setting up DownloadPulse first, then connect again.", code: "browser.pairing.setup_incomplete", params: {}});
    await assert.rejects(startPairing("http://127.0.0.1:8095", "Firefox on Linux"), fails("setup_incomplete"));
    // Another refusal, or one with no readable body, is still the generic failure.
    answering(409, {detail: "Something else", code: "browser.pairing.other"});
    await assert.rejects(startPairing("http://127.0.0.1:8095", "Firefox on Linux"), fails("failed"));
    answering(500, "<html>proxy error</html>");
    await assert.rejects(startPairing("http://127.0.0.1:8095", "Firefox on Linux"), fails("failed"));
    // A server too old to pair is still "too old", whatever its body says.
    answering(404, {code: "browser.pairing.setup_incomplete"});
    await assert.rejects(startPairing("http://127.0.0.1:8095", "Firefox on Linux"), fails("too_old"));
  } finally {
    globalThis.fetch = real;
  }
});

test("a submission refused as too large (413) is \"source_too_large\", whatever its body (1.0.8, WS-A11)", async () => {
  const real = globalThis.fetch;
  const answering = (status: number, body: string, type: string) => {
    globalThis.fetch = async () => new Response(body, {status, headers: {"Content-Type": type}});
  };
  const source = {kind: "torrent" as const, filename: "a.torrent", torrent_base64: "AA=="};
  try {
    // A body cap in front of the route (DownloadPulse's own, or a proxy's): no JSON at all.
    answering(413, "<html><body>413 Request Entity Too Large</body></html>", "text/html");
    assert.deepEqual(await submitJob("http://127.0.0.1:8095", "t", "k", source),
      {ok: false, code: "source_too_large", retryable: false});
    answering(413, JSON.stringify({detail: "Request body too large"}), "application/json");
    assert.deepEqual(await submitJob("http://127.0.0.1:8095", "t", "k", source),
      {ok: false, code: "source_too_large", retryable: false});
    // DownloadPulse's structured refusal is still read as it was.
    answering(422, JSON.stringify({detail: {code: "invalid_source", retryable: false}}), "application/json");
    assert.deepEqual(await submitJob("http://127.0.0.1:8095", "t", "k", source),
      {ok: false, code: "invalid_source", retryable: false});
    answering(500, "<html>proxy error</html>", "text/html");
    assert.deepEqual(await submitJob("http://127.0.0.1:8095", "t", "k", source), {ok: false, code: "failed", retryable: false});
  } finally {
    globalThis.fetch = real;
  }
});

test("EC07: the live figures are only what they should be: well-formed, bounded, a refusal or a failure said as such", async () => {
  const real = globalThis.fetch;
  const asked: {url: string; authorization: string | null}[] = [];
  const answer = (status: number, body: unknown) => {
    globalThis.fetch = async (input, init) => {
      asked.push({url: String(input), authorization: new Headers(init?.headers).get("authorization")});
      return new Response(typeof body === "string" ? body : JSON.stringify(body), {status, headers: {"Content-Type": "application/json"}});
    };
  };
  try {
    answer(200, {jobs: [
      {id: "job_1", bytes_per_second: 2048, estimate: {seconds: 30, indeterminate: false, extra: "x"}, progress: {percent: 40}},
      {id: "job_2", bytes_per_second: -1, estimate: {seconds: -5}, progress: "40%"},
      {id: "job_3", bytes_per_second: "fast", estimate: {seconds: 1e309, indeterminate: true}, progress: null},
      {id: "", bytes_per_second: 1}, {id: 7}, null, "job", {id: "x".repeat(129)},
    ]});
    assert.deepEqual(await readTelemetry("http://127.0.0.1:8095", "dp_key"), [
      {id: "job_1", bytes_per_second: 2048, estimate: {seconds: 30, indeterminate: false}, progress: {percent: 40}},
      {id: "job_2", bytes_per_second: null, estimate: {seconds: null, indeterminate: false}, progress: null},
      {id: "job_3", bytes_per_second: null, estimate: {seconds: null, indeterminate: true}, progress: null},
    ]);
    assert.deepEqual(asked.at(-1), {url: "http://127.0.0.1:8095/api/browser/v1/telemetry", authorization: "Bearer dp_key"});
    // Every one DownloadPulse answers, up to its active-job limit per browser (2000): never cut at 50 (B03).
    answer(200, {jobs: Array.from({length: 2100}, (_, index) => ({id: `job_${index}`}))});
    assert.equal((await readTelemetry("http://127.0.0.1:8095", "dp_key")).length, 2000);
    for (const body of [{}, {jobs: "none"}, "not json"]) {
      answer(200, body);
      await assert.rejects(readTelemetry("http://127.0.0.1:8095", "dp_key"), (error: unknown) => error instanceof ServerError);
    }
    answer(500, {detail: "boom"});
    await assert.rejects(readTelemetry("http://127.0.0.1:8095", "dp_key"),
      (error: unknown) => error instanceof ServerError && error.failure === "failed");
    answer(401, {detail: {code: "token_revoked"}});
    await assert.rejects(readTelemetry("http://127.0.0.1:8095", "dp_key"),
      (error: unknown) => error instanceof ServerError && error.failure !== "failed");
  } finally {
    globalThis.fetch = real;
  }
});

// AUDIT-1.0.16 V6-1 (QUALIFICATION.md): a secured connection's refusal of a submission before it was
// opened carries its code at the top level ({detail: "…", code}): lost is not secured; busy is retried.
test("a submission refused for its secured connection is read from the top-level code: lost not secured, busy retried", async () => {
  const real = globalThis.fetch;
  const answering = (status: number, body: unknown) => {
    globalThis.fetch = async () => new Response(JSON.stringify(body), {status, headers: {"Content-Type": "application/json"}});
  };
  const source = {kind: "links" as const, links: ["https://files.example/a.bin"]};
  const origin = "https://dp.example.net";
  try {
    answering(409, {detail: "DownloadPulse no longer holds this browser's secure connection. Secure it again in the extension.",
      code: "browser.trust.lost", params: {}});
    assert.deepEqual(await submitJob(origin, "t", "k", source), {ok: false, code: "not_secured", retryable: false});
    answering(503, {detail: "DownloadPulse can't check this browser's secure connection right now. Try again shortly.",
      code: "browser.trust.busy", params: {}});
    assert.deepEqual(await submitJob(origin, "t", "k", source), {ok: false, code: "failed", retryable: true});
    // Every other top-level code (an authorization refusal included) stays a failure, never retried.
    answering(403, {detail: "Forbidden", code: "auth.forbidden", params: {}});
    assert.deepEqual(await submitJob(origin, "t", "k", source), {ok: false, code: "failed", retryable: false});
    // DownloadPulse's structured refusal is read as before.
    answering(422, {detail: {code: "invalid_request", message: "Unknown field(s): resource_addresses", retryable: false}});
    assert.deepEqual(await submitJob(origin, "t", "k", source), {ok: false, code: "invalid_request", retryable: false});
  } finally {
    globalThis.fetch = real;
  }
});
