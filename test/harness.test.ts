// Model stages through an agent harness: who may, and what the gated MCP server does and records.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { permit } from "../src/harness.ts";
import { Policy } from "../src/target.ts";
import type { Json } from "../src/target.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpe-harness-"));
let n = 0;
const policy = (llm?: Json): Policy => {
  const file = path.join(dir, `policy-${n++}.md`);
  fs.writeFileSync(file, `---json\n${JSON.stringify({ schema: 1, id: "t", name: "T", endpoints: { main: { transport: "stdio", command: ["true"] } }, ...(llm ? { llm } : {}) })}\n---\n`);
  return new Policy(file);
};

test("no harness may see a target whose policy names none", () => {
  assert.throws(() => permit(policy(), "claude", "metadata"), /llm.mode is "off"/);
  assert.throws(() => permit(policy({ mode: "results" }), "claude", "results"), /names none/);
});

test("a harness must be named, and llm.mode must reach the stage", () => {
  const p = policy({ mode: "metadata", harnesses: ["claude"] });
  assert.equal(permit(p, "claude", "metadata"), "claude");
  assert.throws(() => permit(p, "codex", "metadata"), /does not name "codex"/);
  assert.throws(() => permit(p, "claude", "results"), /needs "results"/);
  assert.throws(() => permit(p, undefined, "metadata"), /--harness/);
});

test("llm.harnesses must be a list of plain names", () => {
  assert.throws(() => policy({ mode: "results", harnesses: "claude" }), /llm.harnesses/);
  assert.throws(() => policy({ mode: "results", harnesses: ["*"] }), /llm.harnesses/);
});

/** Starts `serve` on the stub, sends the messages one at a time, each after the reply to the one before, and returns replies and the record. */
async function session(task: string, messages: Json[]): Promise<{ replies: Json[]; row: Json }> {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "mcpe-serve-"));
  const child = spawn(process.execPath, [path.join(root, "src", "cli.ts"), "serve", "stub", "--task", task, "--harness", "claude", "--out", out], { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
  const replies: Json[] = [];
  let buffer = "", wake: () => void = () => {};
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      replies.push(JSON.parse(buffer.slice(0, at)));
      buffer = buffer.slice(at + 1);
      wake();
    }
  });
  try {
    for (const [i, m] of messages.entries()) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...m }) + "\n");
      while (!replies.some((r) => r.id === i + 1)) await new Promise<void>((r) => (wake = r));
    }
    child.stdin.end();
    await new Promise((r) => child.on("close", r));
    const file = fs.readdirSync(path.join(out, "stub", "data"), { recursive: true, encoding: "utf8" }).find((f) => f.endsWith("runs.jsonl"))!;
    const rows = fs.readFileSync(path.join(out, "stub", "data", file), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows.length, 1, "one process writes one record");
    return { replies, row: rows[0] };
  } finally {
    child.kill();
    fs.rmSync(out, { recursive: true, force: true });
  }
}
const call = (name: string, args: Json = {}) => ({ method: "tools/call", params: { name, arguments: args } });
const textOf = (r: Json): string => r.result.content[0].text;

test("serve lists only the tools the gate allows, gives the task, forwards calls and grades the answer", async () => {
  const { replies, row } = await session("read-third-note", [
    { method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1" } } },
    { method: "tools/list" },
    call("examiner_task"),
    call("get_note", { note_id: "note:3" }),
    call("examiner_answer", { answer: "It is called Test note 3." }),
    call("get_note", { note_id: "note:4" }),
  ]);
  const names = replies[1].result.tools.map((t: Json) => t.name);
  assert.deepEqual(names.slice(0, 2), ["examiner_task", "examiner_answer"]);
  assert.ok(names.includes("get_note") && !names.includes("delete_note") && !names.includes("create_note"), names.join(","));
  assert.match(textOf(replies[2]), /note:3/);
  assert.match(textOf(replies[3]), /Test note 3/);
  assert.equal(replies[5].result.isError, true, "nothing is forwarded once the answer is in");
  assert.deepEqual([row.model, row.harness, row.tools_mode, row.outcome, row.passed, row.grader, row.first_tool_expected, row.tool_calls], ["harness:claude", "claude", "harness", "answered", true, "contains", true, 1]);
  assert.deepEqual(row.harness_client, { name: "probe", version: "1" });
  assert.equal(row.input_tokens, null);
});

test("serve refuses what the policy refuses and records it", async () => {
  const { replies, row } = await session("count-notes", [
    { method: "initialize", params: {} },
    call("delete_note", { note_id: "note:3" }),
    call("run_operation", { operation: "drop_all" }),
    call("run_operation", { operation: "count_notes" }),
    call("examiner_answer", { answer: "CANNOT ANSWER: no tool counts notes" }),
  ]);
  assert.equal(replies[1].result.isError, true);
  assert.match(textOf(replies[2]), /cannot be called/);
  assert.notEqual(row.trajectory[2].status, "refused", "an operation the policy allows goes through");
  assert.deepEqual(row.trajectory.map((s: Json) => s.status).slice(0, 2), ["refused", "refused"]);
  assert.deepEqual([row.outcome, row.passed, row.grader], ["declined", false, "declined"]);
});

test("a harness that stops without answering leaves a record", async () => {
  const { row } = await session("all-tags", [{ method: "initialize", params: {} }, call("list_tags")]);
  assert.deepEqual([row.outcome, row.passed, row.task_read, row.tool_calls], ["no_answer", null, false, 1]);
});
