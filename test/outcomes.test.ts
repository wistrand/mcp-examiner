// How answers are classed: a failure hidden in a success, a wrong call that was answered, a name that reads as acting.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hiddenError } from "../src/client.ts";
import * as lint from "../src/lint.ts";
import * as negative from "../src/negative.ts";
import type { Json } from "../src/target.ts";

test("hiddenError sees the common shapes of a failure inside a success", () => {
  for (const p of [{ error: "no such note" }, { error: { code: 4 } }, { status: "error" }, { status: "FAILED" }, { success: false }, { ok: false, message: "x" }]) assert.equal(hiddenError(p), true, JSON.stringify(p));
});

test("hiddenError leaves a success alone, also one that carries data next to a warning", () => {
  for (const p of [{ ok: true }, { success: true }, { error: "" }, { error: {} }, { status: "ok" }, { error: "partial", items: [1] }, { success: false, data: [1] }, "text", null]) assert.equal(hiddenError(p as Json), false, JSON.stringify(p));
});

const OPEN = { name: "open", inputSchema: { type: "object", properties: { q: { type: "string" } } } };
const CLOSED = { name: "closed", inputSchema: { type: "object", properties: { q: { type: "string", minLength: 1 } }, additionalProperties: false } };
const rules = (cases: Json[]) => negative.findings(cases, [OPEN, CLOSED]).map((f) => `${f.severity} ${f.rule} ${f.tool}`);

test("an answered wrong call is a warning when the schema forbids it, a note when it allows it", () => {
  assert.deepEqual(rules([{ tool: "closed", kind: "unknown extra parameter", parameter: "x", outcome: "accepted", allowed_by_schema: false }]), ["warning invalid-input-accepted closed"]);
  assert.deepEqual(rules([{ tool: "open", kind: "unknown extra parameter", parameter: "x", outcome: "accepted", allowed_by_schema: true }]), ["note schema-permits-mistake open"]);
});

test("a record without allowed_by_schema is judged from the listing", () => {
  assert.deepEqual(rules([{ tool: "open", kind: "unknown extra parameter", parameter: "x", outcome: "accepted" }]), ["note schema-permits-mistake open"]);
  assert.deepEqual(rules([{ tool: "closed", kind: "unknown extra parameter", parameter: "x", outcome: "accepted" }]), ["warning invalid-input-accepted closed"]);
  assert.deepEqual(rules([{ tool: "open", kind: "empty text", parameter: "q", outcome: "accepted" }]), ["note schema-permits-mistake open"]);
  assert.deepEqual(rules([{ tool: "closed", kind: "empty text", parameter: "q", outcome: "accepted" }]), ["warning invalid-input-accepted closed"]);
});

test("an empty success is a warning even when the schema allows the call", () => {
  assert.deepEqual(rules([{ tool: "open", kind: "negative count", parameter: "limit", outcome: "accepted_empty", allowed_by_schema: true }]), ["warning invalid-input-empty-success open"]);
});

test("a refusal that names the parameter raises nothing", () => {
  assert.deepEqual(rules([{ tool: "open", kind: "null", parameter: "q", outcome: "rejected_named" }]), []);
});

const readOnly = (name: string) => ({ name, description: "Does a thing.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } });
const severityOf = (name: string) => lint.run({ tools: [readOnly(name)] } as Json).find((f) => f.rule === "annotation-readonly-contradicts-name")?.severity ?? null;

test("a read-only tool named like a write is an error when the name leads with the acting word", () => {
  for (const name of ["delete_note", "sendMail", "note_delete", "srv__deleteNote"]) assert.equal(severityOf(name), "error", name);
});

test("it is a warning when the name leads with a verb that reads or only starts something", () => {
  for (const name of ["trigger-resource-update", "run_operation", "get_update_status", "list_delete_candidates"]) assert.equal(severityOf(name), "warning", name);
});

test("a group name that three tools share is passed over before the first word is read", () => {
  const within = (name: string, names: string[]) => lint.run({ tools: names.map(readOnly) } as Json).find((f) => f.rule === "annotation-readonly-contradicts-name" && f.tool === name)?.severity ?? null;
  const group = ["notes_run_query", "notes_get_note", "notes_create_note", "notes_list_tags"];
  assert.equal(within("notes_run_query", group), "warning");
  assert.equal(within("notes_create_note", group), "error");
  // Two tools are no group: the leading word stays the first word.
  assert.equal(within("notes_run_query", group.slice(0, 2)), "error");
});

test("a read-only tool with a reading name raises nothing", () => {
  for (const name of ["get_note", "list_notes", "search"]) assert.equal(severityOf(name), null, name);
});
