// The gate: what a policy lets through, and in which order its keys decide.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Policy, TargetError } from "../src/target.ts";
import type { Json } from "../src/target.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpe-gate-"));
let n = 0;
const BASE = { schema: 1, id: "t", name: "T", endpoints: { main: { transport: "stdio", command: ["true"] } } };
const policy = (extra: Json = {}): Policy => {
  const file = path.join(dir, `policy-${n++}.md`);
  fs.writeFileSync(file, `---json\n${JSON.stringify({ ...BASE, ...extra })}\n---\n\n# Policy\n`);
  return new Policy(file);
};
const RO = { readOnlyHint: true };

test("a policy with no calls block allows no call", () => {
  const p = policy();
  assert.deepEqual(p.decide({ name: "get_note", annotations: RO }), [false, "calls.mode is none"]);
});

test("a policy with no data block stores shape only", () => {
  assert.equal(policy().storage("get_note").mode, "shape");
});

test("an unknown key is an error, at the top level and inside a block", () => {
  assert.throws(() => policy({ bogus: 1 }), TargetError);
  assert.throws(() => policy({ calls: { mode: "read-only", max_cals: 3 } }), /unknown key/);
});

test("a limit that is not a number is an error, not unlimited", () => {
  assert.throws(() => policy({ calls: { mode: "read-only", max_calls: "many" } }), /must be a number/);
});

test("read-only mode calls a tool only on readOnlyHint, and not when it is also destructive", () => {
  const p = policy({ calls: { mode: "read-only" } });
  assert.equal(p.decide({ name: "get_note", annotations: RO })[0], true);
  assert.equal(p.decide({ name: "get_note" })[0], false);
  assert.equal(p.decide({ name: "get_note", annotations: { readOnlyHint: true, destructiveHint: true } })[0], false);
});

test("listed mode ignores annotations", () => {
  const p = policy({ calls: { mode: "listed", allow: ["get_*"] } });
  assert.equal(p.decide({ name: "get_note" })[0], true);
  assert.equal(p.decide({ name: "list_notes", annotations: RO })[0], false);
});

test("calls.deny wins over calls.allow and over the annotation", () => {
  const p = policy({ calls: { mode: "read-only", allow: ["delete_*"], deny: ["delete_*"] } });
  assert.deepEqual(p.decide({ name: "delete_note", annotations: RO }), [false, "calls.deny matches (delete_*)"]);
});

test("calls.mode none wins over calls.allow", () => {
  const p = policy({ calls: { mode: "none", allow: ["get_*"] } });
  assert.equal(p.decide({ name: "get_note", annotations: RO })[0], false);
});

test("a dispatch tool is judged by its selecting argument", () => {
  const p = policy({ calls: { mode: "read-only", operations: { run: { argument: "op", allow: ["count_*"], deny: ["count_all"] } } } });
  const run = { name: "run", annotations: RO };
  assert.equal(p.decideCall(run, { op: "count_notes" })[0], true);
  assert.equal(p.decideCall(run, { op: "count_all" })[0], false, "the entry's deny wins over its allow");
  assert.equal(p.decideCall(run, { op: "drop_notes" })[0], false);
  assert.equal(p.decideCall(run, {})[0], false, "a missing argument cannot be judged, so it is not sent");
  assert.equal(p.decideCall(run, { op: 7 })[0], false);
});

test("a dispatch tool the gate refuses stays refused whatever the argument", () => {
  const p = policy({ calls: { mode: "read-only", operations: { run: { argument: "op", allow: ["*"] } } } });
  assert.equal(p.decideCall({ name: "run" }, { op: "count_notes" })[0], false);
});

test("redact_tools forces redacted storage under store_results full", () => {
  const p = policy({ data: { store_results: "full", redact_tools: ["who*"] } });
  assert.equal(p.storage("whoami").mode, "redacted");
  assert.equal(p.storage("get_note").mode, "full");
});
