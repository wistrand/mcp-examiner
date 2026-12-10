// The grade: the share of tools with a measured problem, held at B by an error, with judgements beside it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { grade, letterOf } from "../src/report.ts";
import type { Collected } from "../src/report.ts";
import type { Finding } from "../src/records.ts";

const f = (level: string, severity: string, tool: string | null): Finding => ({ rule: "r", severity, level, source: "mcpe", tool, message: "", evidence: null }) as Finding;
const tools = Array.from({ length: 10 }, (_, i) => ({ name: `t${i}` }));
const base = (findings: Finding[], extra: object = {}): Collected => ({
  snap: { tools }, conformance: {}, smoke: tools.map((t) => ({ tool: t.name, status: "ok" })), negative: [], pagination: [],
  judgements: null, evals: [], findings, ...extra,
}) as unknown as Collected;

test("letters", () => {
  assert.deepEqual([100, 90, 89, 80, 70, 60, 59, 0].map(letterOf), ["A", "A", "B", "B", "C", "D", "F", "F"]);
});

test("a clean endpoint is an A; nothing measured is no grade", () => {
  assert.equal(grade(base([])).letter, "A");
  assert.equal(grade({ snap: null, conformance: null, smoke: [], negative: [], pagination: [], judgements: null, evals: [], findings: [] } as unknown as Collected).letter, null);
});

test("tools with a problem are counted over all measured areas, each once", () => {
  // t0, t1 in the listing, t1, t2 in behaviour: three of ten tools. Two warnings on one tool count once.
  const g = grade(base([f("static", "warning", "t0"), f("static", "warning", "t1"), f("dynamic", "warning", "t1"), f("dynamic", "warning", "t2"), f("static", "note", "t9")]));
  assert.equal(g.score, 70);
  assert.equal(g.letter, "C");
  assert.deepEqual(g.areas.filter((a) => a.counted).map((a) => a.score), [100, 80, 80]);
});

test("a measured error holds an A at B", () => {
  const g = grade(base([f("dynamic", "error", "t0")]));
  assert.deepEqual([g.score, g.letter, g.held], [90, "B", true]);
});

test("a judgement is scored beside the grade, never in it", () => {
  const judged = tools.map((t) => f("model-review", "warning", t.name));
  const g = grade(base(judged, { judgements: { tools }, evals: [{ passed: false }] }));
  assert.equal(g.letter, "A");
  assert.deepEqual(g.areas.filter((a) => !a.counted).map((a) => a.score), [0, 0]);
});
