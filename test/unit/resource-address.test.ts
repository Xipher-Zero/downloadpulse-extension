// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from "node:test";
import assert from "node:assert/strict";
import {resourceAddress} from "../../src/shared/server";

// AUDIT-1.0.17 R2-D2: where a download was asked for is named beside it only in a form DownloadPulse
// takes (core external/service.py: at most 8192 characters, a link with a host and a valid port);
// any other would make it refuse the whole download, so the link goes alone.
test("a resource address is sent only as DownloadPulse takes it: at most 8192 characters, http(s), a host", () => {
  const base = "https://files.example/releases/download/v1/a.tar.gz";
  const padded = (length: number) => `${base}?pad=${"a".repeat(length - base.length - 5)}`;
  assert.equal(padded(8192).length, 8192);
  for (const kept of [base, "http://192.168.1.20:8080/a.bin", "https://[2001:db8::1]/a.bin", padded(8192)]) {
    assert.equal(resourceAddress(kept), kept, kept.slice(0, 60));
  }
  for (const omitted of ["", padded(8193), padded(20000), "ftp://files.example/a.bin", "javascript:alert(1)", "https:///a.bin",
    "https://files.example:0/a.bin", " https://files.example/a.bin", "https://files.example/a b.bin", "not a url",
    "file:///etc/passwd", "https://FILES.example/a.bin"]) {
    assert.equal(resourceAddress(omitted), null, omitted.slice(0, 60));
  }
});
