// What leaves a result under the redacted storage mode, and what is cut from a quoted message.
import assert from "node:assert/strict";
import { test } from "node:test";
import { redact, scrub } from "../src/records.ts";

test("redact keeps short values under enum-like keys", () => {
  assert.deepEqual(redact({ error_code: "E42", statusCode: "OK", contentType: "json", type: "note" }), { error_code: "E42", statusCode: "OK", contentType: "json", type: "note" });
});

test("redact does not keep a value because the key contains a kept word", () => {
  const out = redact({ passcode: "hunter2", postcode: "11122", information: "secretish", community: "abc" });
  for (const v of Object.values(out)) assert.match(String(v), /^<redacted /);
});

test("redact never keeps a mail address, whatever the key", () => {
  assert.equal(redact({ code: "a@b.se" }).code, "<redacted email len=6>");
});

test("redact names the kind of what it replaced", () => {
  assert.equal(redact("a".repeat(40)), "<redacted hex len=40>");
  assert.equal(redact("10.1.2.3"), "<redacted ip len=8>");
  assert.equal(redact("fe80::1:2"), "<redacted ip len=9>");
  assert.equal(redact("https://example.com/x"), "<redacted url len=21>");
  assert.equal(redact("two words"), "<redacted text len=9>");
});

test("redact keeps dates, numbers and booleans, and walks arrays", () => {
  assert.deepEqual(redact({ at: "2026-01-02T03:04:05Z", n: 3, ok: true, names: ["Ada"] }), { at: "2026-01-02T03:04:05Z", n: 3, ok: true, names: ["<redacted token len=3>"] });
});

test("scrub removes URLs, mail addresses, IP addresses and long tokens", () => {
  const out = scrub(`user joe.doe@example.com failed at 10.0.0.1 see https://example.com/a?b=c key ${"k".repeat(40)}`);
  assert.equal(out, "user <mail> failed at <ip> see <url> key <token>");
});

test("scrub cuts a message at the limit", () => {
  assert.equal(scrub("x".repeat(20) + " " + "y".repeat(20), 10).length, 10);
});
