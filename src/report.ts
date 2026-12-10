/**
 * The report: one HTML page per target, endpoint and date, built from that date's data only.
 *
 * collect() recomputes every finding from the stage data on each build, so a number in a report is
 * never typed by hand. stages() says what ran and steps() what to do next, both from the same data;
 * the page and the command line print the same list of steps.
 *
 * The page is ordered for a first reader: the counts and what ran, what to do next, the findings by
 * rule (why the rule matters and what to do, from rules.ts, then every tool it was seen on), the
 * numbers of each stage, the policy, and one row per tool. Model judgements keep their own section.
 * No result content is printed: counts, shapes, text of the listing quoted as evidence, and scrubbed
 * messages only.
 */
import fs from "node:fs";
import path from "node:path";
import * as evals from "./evals.ts";
import * as lint from "./lint.ts";
import * as monitor from "./monitor.ts";
import * as negative from "./negative.ts";
import * as pagination from "./pagination.ts";
import { LEVELS, REQUIREMENTS, SEVERITIES, now, quantile, readJson, readJsonl, writeJson } from "./records.ts";
import type { Finding, Level, Requirement, Severity } from "./records.ts";
import * as review from "./review.ts";
import { explain as explainOwn } from "./rules.ts";
import type { Explanation } from "./rules.ts";
import * as smoke from "./smoke.ts";
import * as snapshot from "./snapshot.ts";
import * as style from "./style.ts";
import { ROOT, TODAY, globMatch, stamp } from "./target.ts";
import type { Json, Target, Tool } from "./target.ts";

export interface Collected {
  target: string;
  endpoint: string;
  date: string;
  snap: snapshot.Snapshot | null;
  previous: string | null;
  diff: Json | null;
  conformance: Json | null;
  smoke: Json[];
  negative: Json[];
  /** Tools negative testing left out, each with the reason. */
  skipped: Json[];
  pagination: Json[];
  /** Monitor polls of the date. */
  polls: number;
  judgements: Json | null;
  /** A review worksheet was written and has no judgements next to it yet. */
  worksheet: boolean;
  evals: Json[];
  /** The target's style guide and one row per rule of it; null and empty when the target has no style.md. */
  style: style.Style | null;
  coverage: style.Row[];
  /** The findings of each stage, keyed by stage id; `findings` is all of them in stage order. */
  byStage: Record<string, Finding[]>;
  /** Departures from the target's style guide: findings with `requirement`. Never part of `findings`. */
  violations: Finding[];
  findings: Finding[];
}

/** Where the examiner lives, for a report to link back to: `homepage` in package.json. */
const HOME: string = String(readJson(path.join(ROOT, "package.json"))?.homepage ?? "https://mcp-examiner.org");

// The explanations of the style rules of the target collected last; a style rule explains itself in style.md.
let STYLE_EXPLAIN: Record<string, Explanation> = {};
// The rules of that guide which the guide itself marks as questionable, with the reason.
let QUESTIONABLE: Record<string, string> = {};
const explain = (rule: string): Explanation | null => explainOwn(rule) ?? STYLE_EXPLAIN[rule] ?? null;

export function collect(target: Target, endpoint: string, date: string): Collected {
  const have = snapshot.stamps(target, endpoint, date);
  const snap = have.length ? snapshot.load(target, endpoint, have.at(-1)) : null;
  const previous = have.length > 1 ? have.at(-2)! : null;
  const diff = snap && previous ? snapshot.diff(snapshot.load(target, endpoint, previous)!, snap) : null;
  const conformance = readJson(path.join(target.dataDir(date, ["conformance"], false), `${endpoint}.json`));
  const smokeRows = smoke.load(target, endpoint, date);
  const negDir = target.dataDir(date, ["negative", endpoint], false);
  const cases = readJsonl(path.join(negDir, "cases.jsonl"));
  const pages = readJsonl(path.join(target.dataDir(date, ["pagination", endpoint], false), "pagination.jsonl"));
  const judgements = review.load(target, endpoint, date);
  const runs = evals.load(target, endpoint, date);
  const byStage: Record<string, Finding[]> = {
    lint: snap ? lint.run(snap) : [],
    diff: diff ? snapshot.diffFindings(diff) : [],
    conformance: conformance?.findings ?? [],
    smoke: smoke.findings(smokeRows),
    negative: negative.findings(cases, snap?.tools ?? []),
    pagination: pagination.findings(pages),
    monitor: monitor.findings(target, endpoint, date),
    review: snap && judgements ? review.findings(target, snap, judgements) : [],
    eval: evals.findings(runs),
  };
  // Style violations are a category of their own. A reviewer's judgements on the guide's reader rules are
  // violations too, so they move from the review to the style guide. A rule of the guide that takes up
  // findings of the examiner's own rules leaves those findings where they are.
  const st = style.load(target);
  const own = Object.values(byStage).flat();
  for (const k of Object.keys(byStage)) byStage[k] = byStage[k]!.filter((f) => !f.requirement);
  const violations = [...style.findings(st, snap, smokeRows, own.filter((f) => !f.requirement)), ...own.filter((f) => f.requirement)];
  byStage.style = violations;
  const all = Object.values(byStage).flat();
  QUESTIONABLE = style.questionable(st);
  STYLE_EXPLAIN = Object.fromEntries((st?.rules ?? []).map((r) => [`style-${r.id}`, { title: r.title, why: r.why, fix: r.fix }]));
  return {
    style: st, coverage: st ? style.coverage(st, all, Boolean(snap), smokeRows.some((r) => r.status === "ok"), Array.isArray(judgements?.rules) ? judgements.rules : []) : [],
    target: target.id, endpoint, date, snap, previous, diff, conformance, smoke: smokeRows, negative: cases,
    skipped: readJson(path.join(negDir, "skipped.json")) ?? [], pagination: pages,
    polls: readJsonl(path.join(target.dataDir(date, ["monitor", endpoint], false), "polls.jsonl")).length,
    judgements, worksheet: !judgements && fs.existsSync(path.join(target.dataDir(date, ["review", endpoint], false), "worksheet.json")),
    evals: runs, byStage, findings: all.filter((f) => !f.requirement), violations,
  };
}

// ---------------------------------------------------------------- what ran

const ANSWERED = ["ok", "empty"];
const RANK: Record<string, number> = { ok: 0, empty: 1, hidden_error: 2, tool_error: 3, rpc_error: 3, http_error: 4, transport_error: 4, skipped: 5, not_called: 6 };

/** The smoke records by tool: a tool with several fixtures counts by its best call. */
function smokeView(rows: Json[]) {
  const best = new Map<string, Json>();
  for (const r of rows) if (!best.has(r.tool) || (RANK[r.status] ?? 9) < (RANK[best.get(r.tool).status] ?? 9)) best.set(r.tool, r);
  const pick = (f: (r: Json) => boolean) => [...best.values()].filter(f).map((r) => r.tool as string).sort();
  const guess = (r: Json) => String(r.argument_source ?? "").includes("guess");
  const tried = (r: Json) => !ANSWERED.includes(r.status) && !["skipped", "not_called"].includes(r.status);
  return {
    best,
    calls: rows.filter((r) => !["skipped", "not_called"].includes(r.status)).length,
    answered: pick((r) => ANSWERED.includes(r.status)),
    guessed: pick((r) => tried(r) && guess(r)),
    failed: pick((r) => tried(r) && !guess(r)),
    unreached: pick((r) => r.status === "skipped"),
    notCalled: pick((r) => r.status === "not_called"),
  };
}

type State = "done" | "partly" | "not run";

export interface Stage {
  id: string;
  name: string;
  /** What the stage does and what it sends to the server. */
  does: string;
  state: State;
  /** What it did on this date, in a few words. */
  here: string;
  findings: Finding[];
}

/** Every stage in pipeline order, run or not. */
/** One area of the grade: a level of analysis, scored 0 to 100. `counted` is false for a model's judgement, which is shown beside the grade and never in it. */
export interface Area { id: string; name: string; score: number | null; letter: string | null; basis: string; counted: boolean }
export interface Grade { letter: string | null; score: number | null; held: boolean; errors: number; basis: string; areas: Area[] }

/** The lowest score of each letter. */
export const GRADES: [number, string][] = [[90, "A"], [80, "B"], [70, "C"], [60, "D"], [0, "F"]];
export const letterOf = (score: number): string => GRADES.find(([min]) => score >= min)![1];
/** A tool with an error or a warning counts as one tool with a problem, however many it has. A finding on no tool takes these points off flat. Notes take nothing. */
const FLAT: Record<string, number> = { error: 25, warning: 10 };
/** With a measured error the grade is no better than this. */
const HELD_AT = "B";

function scoreOf(fs: Finding[], tools: number): { score: number; basis: string } {
  const flagged = new Set<string>();
  let flat = 0, loose = 0;
  for (const f of fs) {
    if (!(f.severity in FLAT)) continue;
    if (f.tool) flagged.add(f.tool);
    else (flat += FLAT[f.severity]!), loose++;
  }
  const share = tools > 0 ? Math.min(1, flagged.size / tools) : 0;
  return { score: Math.max(0, Math.round(100 - 100 * share - flat)), basis: `${flagged.size} of ${plural(tools, "tool")} with an error or warning${loose ? `, ${loose} on the server` : ""}` };
}

/**
 * One letter for the endpoint, from what was measured: 100 less the share of listed tools with an error or warning
 * in any measured area. Not the mean or the weakest of the areas: each area flags other tools, so every area can look
 * fair while a third of the tools has a problem. Style violations and notes take nothing. A model's judgement is
 * scored beside it.
 */
export function grade(c: Collected): Grade {
  const at = (level: Level) => c.findings.filter((f) => f.level === level);
  const area = (id: string, name: string, counted: boolean, ran: boolean, make: () => { score: number | null; basis: string }): Area => {
    const m = ran ? make() : { score: null, basis: "not run" };
    return { id, name, counted, score: m.score, letter: m.score === null ? null : letterOf(m.score), basis: m.basis };
  };
  const listed = c.snap?.tools.length ?? 0;
  const touched = new Set([...c.smoke.filter((r) => r.status !== "not_called"), ...c.negative, ...c.pagination].map((r) => r.tool).filter(Boolean)).size;
  const graded = c.evals.filter((r) => typeof r.passed === "boolean");
  const areas = [
    area("conformance", "Protocol", true, Boolean(c.conformance), () => scoreOf(at("conformance"), listed)),
    area("static", "Listing", true, Boolean(c.snap), () => scoreOf(at("static"), listed)),
    area("dynamic", "Behaviour", true, touched > 0, () => scoreOf(at("dynamic"), touched)),
    area("model-review", "Listing, as judged", false, Boolean(c.judgements), () => scoreOf(at("model-review"), c.judgements?.tools?.length ?? 0)),
    area("eval", "Tasks solved", false, c.evals.length > 0, () => graded.length
      ? { score: Math.round((100 * graded.filter((r) => r.passed).length) / graded.length), basis: `${graded.filter((r) => r.passed).length} of ${plural(graded.length, "graded run")} passed` }
      : { score: null, basis: "no run was graded" }),
  ];
  const counted = areas.filter((a) => a.counted && a.score !== null);
  if (!counted.length) return { letter: null, score: null, held: false, errors: 0, basis: "", areas };
  const { score, basis } = scoreOf(c.findings.filter((f) => counted.some((a) => a.id === f.level)), listed);
  const errors = c.findings.filter((f) => f.severity === "error" && counted.some((a) => a.id === f.level)).length;
  const free = letterOf(score), held = errors > 0 && free < HELD_AT;
  return { letter: held ? HELD_AT : free, score, held, errors, basis, areas };
}

/** "grade D (64 of 100: 43 of 119 tools with an error or warning)", or why there is none. */
export function gradeText(g: Grade): string {
  if (!g.letter) return "no grade: nothing was measured";
  return `grade ${g.letter} (${g.score} of 100: ${g.basis}${g.held ? `; held at ${HELD_AT} by ${plural(g.errors, "error")}` : ""})`;
}

/**
 * The options that made the review or the eval of this date, read from its records: the harness and model, or the
 * model reached through an endpoint. Empty for another stage, and when the records do not say.
 */
export function madeWith(c: Collected, id: string, harnesses: string[]): string {
  const of = (source: string): string => {
    const m = /^(agent|harness|model):([^/]+)(?:\/(.+))?$/.exec(source);
    if (!m) return source && !source.includes(":") ? ` --model ${source}` : "";
    if (m[1] === "model") return ` --model ${source.slice(6)}`;
    // A worksheet filled in by hand says "agent:<who>"; with a model after a slash it is the older form of a harness review.
    if (m[1] === "agent" && !(m[3] && harnesses.includes(m[2]!))) return " --worksheet";
    return harnesses.includes(m[2]!) ? ` --harness ${m[2]}${m[3] ? ` --model ${m[3]}` : ""}` : "";
  };
  if (id === "review" && c.judgements) return of(String(c.judgements.reviewer ?? ""));
  if (id === "eval" && c.evals.length) {
    const runs = Math.max(...c.evals.map((r) => Number(r.run) || 1));
    return `${of(String(c.evals.at(-1)!.model))}${runs > 1 ? ` --runs ${runs}` : ""}`;
  }
  return "";
}

/** Who gave a judgement, in words: "harness:claude/sonnet" names a harness and its model, "agent:<who>" whoever filled in a worksheet, anything else a model reached through an endpoint. */
export function who(source: string): string {
  const m = /^(agent|harness|model):(.+)$/.exec(source);
  if (!m) return `model ${source}, through a model endpoint`;
  if (m[1] === "model") return `model ${m[2]}, through a model endpoint`;
  const at = m[2]!.indexOf("/");
  if (at > 0) return `harness ${m[2]!.slice(0, at)}, model ${m[2]!.slice(at + 1)}`;
  return m[1] === "harness" ? `harness ${m[2]}, on its own default model` : `${m[2]}, by worksheet`;
}

/** The models behind this report's judgements, short: one name when every stage used the same, else one item per stage. Empty when none did. */
export function judges(c: Collected): string[] {
  const out: string[] = [];
  const short = (source: string) => {
    const m = /^(agent|harness|model):(.+)$/.exec(source);
    if (!m) return source;
    // "harness:" is written by a stage the examiner ran through a harness; "agent:<who>" by whoever filled in a worksheet.
    // "agent:<harness>/<model>" is the form such a review had before 2026-12-10.
    return m[1] === "model" ? m[2]! : m[1] === "harness" || m[2]!.includes("/") ? `${m[2]} (harness)` : `${m[2]} (worksheet)`;
  };
  if (c.judgements) out.push(`review ${short(String(c.judgements.reviewer ?? "unknown"))}`);
  if (c.evals.length) {
    const graders = [...new Set(c.evals.map((r) => /^rubric \(model:(.+)\)$/.exec(String(r.grader))?.[1]).filter(Boolean) as string[])];
    out.push(`eval ${[...new Set(c.evals.map((r) => String(r.model)))].map(short).join(", ")}`);
    if (graders.length) out.push(`rubrics ${graders.map(short).join(", ")}`);
  }
  // One name when every stage used the same.
  const names = new Set(out.map((x) => x.slice(x.indexOf(" ") + 1)));
  return names.size === 1 ? [[...names][0]!] : out;
}

export function stages(c: Collected): Stage[] {
  const sv = smokeView(c.smoke);
  const tested = c.pagination.filter((r) => !r.left_out);
  const avoidable = c.skipped.filter((s) => !String(s.why).includes("policy"));
  const d = c.diff;
  const row = (id: string, name: string, does: string, state: State, here: string): Stage => ({ id, name, does, state, here, findings: c.byStage[id] ?? [] });
  const confChecks = Object.keys(c.conformance?.observations ?? {});
  const confSkipped = confChecks.filter((k) => c.conformance.observations[k]?.skipped !== undefined);
  return [
    row("snapshot", "Snapshot", "Asks the server for its tools, prompts and resources and stores the answer. No tool is called.",
      c.snap ? "done" : "not run", c.snap ? `${c.snap.tools.length} tools, captured ${c.snap.captured}` : ""),
    row("lint", "Lint", "Checks the stored listing against the static rules. Nothing is sent.",
      c.snap ? "done" : "not run", c.snap ? `${c.snap.tools.length} tools checked` : ""),
    row("diff", "Diff", "Compares this snapshot with the one before it.",
      d ? "done" : "not run", d ? `since ${c.previous}: ${d.added.length} added, ${d.removed.length} removed, ${d.renamed.length} renamed, ${d.changed.length} changed` : "needs an earlier snapshot"),
    row("conformance", "Conformance", "Sends protocol methods (initialize, ping, the list methods, one unknown method) and reads the login metadata. No real tool is called.",
      c.conformance ? (confSkipped.length ? "partly" : "done") : "not run", c.conformance ? `protocol ${c.conformance.observations?.initialize?.negotiated_version ?? "not negotiated"}; ${plural(confChecks.length - confSkipped.length, "check")} made${confSkipped.length ? `, ${confSkipped.length} skipped (${confSkipped.map((k) => k.replace(/_/g, " ")).join(", ")})` : ""}` : ""),
    row("smoke", "Smoke test", "Calls every tool the policy allows once, with arguments that should work, and checks each result against the tool's outputSchema.",
      !sv.calls ? "not run" : sv.guessed.length + sv.failed.length + sv.unreached.length ? "partly" : "done",
      sv.calls ? `${sv.answered.length} of ${sv.best.size - sv.notCalled.length} tools answered; ${sv.notCalled.length} not called` : c.smoke.length ? `no tool called: the policy allows none of ${sv.notCalled.length}` : ""),
    row("negative", "Negative testing", "Repeats each call that answered with one mistake at a time, and records whether the server refuses it and how clearly.",
      !c.negative.length ? "not run" : avoidable.length ? "partly" : "done",
      c.negative.length ? `${c.negative.length} wrong calls on ${new Set(c.negative.map((x) => x.tool)).size} tools; ${c.skipped.length} tools left out` : c.skipped.length ? `no wrong call sent: ${plural(c.skipped.length, "tool")} left out` : ""),
    row("pagination", "Pagination", "For each tool with a page size: asks for a small, a larger and an oversize page, and for the second page.",
      !tested.length ? "not run" : tested.length < c.pagination.length ? "partly" : "done",
      tested.length ? `${tested.length} of ${c.pagination.length} tools with a page size tested` : c.pagination.length ? `none of ${plural(c.pagination.length, "tool")} with a page size could be tested` : ""),
    ...(c.style ? [row("style", "Style guide", "Checks the listing and the results against the rules in the target's style.md.",
      c.snap ? ("done" as State) : ("not run" as State), c.snap ? `${c.coverage.length} rules; ${c.coverage.filter((r) => r.state === "checked").length} checked, ${c.coverage.filter((r) => r.state === "checked" && r.failing).length} not followed` : "")] : []),
    row("monitor", "Monitor", "Polls tools/list over a period and records tools that change, vanish or come back.",
      c.polls ? "done" : "not run", c.polls ? `${c.polls} polls` : ""),
    row("review", "Review", "A model or a person reads the listing against a rubric. Nothing is sent to the server.",
      c.judgements ? "done" : "not run", c.judgements ? `${c.judgements.tools?.length ?? 0} tools judged by ${who(String(c.judgements.reviewer ?? "reviewer:unknown"))}` : c.worksheet ? "worksheet written, not filled in" : ""),
    row("eval", "Eval", "A model solves the target's tasks with the tools, through the policy gate.",
      c.evals.length ? "done" : "not run", c.evals.length ? `${c.evals.length} runs over ${new Set(c.evals.map((r) => r.task)).size} tasks by ${[...new Set(c.evals.map((r) => String(r.model)))].map(who).join("; ")}` : ""),
  ];
}

// ---------------------------------------------------------------- what to do next

export interface Step {
  group: "Act on what was found" | "Complete the analysis" | "Keep it current";
  title: string;
  /** Plain text; `backticks` mark code, and `[words](#anchor)` points at a part of the report. */
  text: string;
  commands: string[];
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const some = (names: string[], max = 6): string => names.slice(0, max).map((n) => `\`${n}\``).join(", ") + (names.length > max ? ` and ${names.length - max} more` : "");
const title = (rule: string): string => explain(rule)?.title ?? rule;
/** A rule's title as a pointer to its card in the report: kind is the severity, or "style" for a violation. */
const ref = (rule: string, kind: string): string => `[${title(rule).replace(/[\[\]]/g, "")}](#r-${rule}-${kind})`;

/** What a reader should do after this report, most pressing first. Derived from the data, not written by hand. */
export function steps(target: Target, c: Collected): Step[] {
  const p = target.policy;
  const id = target.id;
  const ep = c.endpoint !== Object.keys(p.endpoints)[0] ? ` --endpoint ${c.endpoint}` : "";
  /** A command that adds to this report: it carries --date when the report is of an earlier day. */
  const cmd = (verb: string, extra = "", dated = true): string => `./mcp-examiner ${verb} ${id}${extra}${ep}${dated && c.date !== TODAY ? ` --date ${c.date}` : ""}`;
  const rebuild = cmd("report", "");
  const policyFile = `${rel(target.dir)}/policy.md`;
  const out: Step[] = [];
  if (!c.snap) {
    return [{ group: "Complete the analysis", title: "Capture the tool listing", text: "There is no snapshot yet, so there is nothing to analyse. The snapshot asks the server for its tools and stores the answer; no tool is called.", commands: [cmd("snapshot", "", false), cmd("lint", "", false), cmd("report", "", false)] }];
  }
  const tools = c.snap.tools;
  const sv = smokeView(c.smoke);
  const denied = (name: string) => p.deny.some((g) => globMatch(name, g));
  const errors = c.findings.filter((f) => f.severity === "error");
  const warnings = c.findings.filter((f) => f.severity === "warning");
  const byRule = (list: Finding[]) => [...Map.groupBy(list, (f) => f.rule).entries()].sort((a, b) => b[1].length - a[1].length);

  // ---- act
  const risky = [...new Set(c.findings.filter((f) => f.tool && ["gate-allows-tool-judged-to-act", "annotation-readonly-contradicts-name"].includes(f.rule) && !denied(f.tool) && !p.dispatch(f.tool)).map((f) => f.tool!))].sort();
  if (risky.length) {
    out.push({ group: "Act on what was found", title: p.callMode === "none" ? `Note ${plural(risky.length, "tool")} to deny before any call` : `Check ${plural(risky.length, "tool")} the policy may call by mistake`,
      text: `${some(risky)} ${risky.length === 1 ? "looks" : "look"} as if ${risky.length === 1 ? "it changes" : "they change"} something, and \`calls.deny\` does not name ${risky.length === 1 ? "it" : "them"}. Read the description before ${p.callMode === "none" ? "opening the policy" : "any dynamic stage runs again"}. Add each tool that acts to \`calls.deny\` in \`${policyFile}\`.`,
      commands: [cmd("policy", "", false)] });
  }
  if (errors.length) {
    out.push({ group: "Act on what was found", title: `Read the ${plural(errors.length, "error")} first`,
      text: `${byRule(errors).slice(0, 4).map(([rule, list]) => `${ref(rule, "error")} (${list.length})`).join("; ")}${byRule(errors).length > 4 ? "; and others" : ""}. Each finding below says why it matters and what to do.`, commands: [] });
  }
  if (c.diff && c.diff.added.length + c.diff.removed.length + c.diff.renamed.length + c.diff.changed.length > 0) {
    out.push({ group: "Act on what was found", title: `Look at what changed since ${c.previous}`,
      text: "The listing differs from the previous snapshot. A changed description or annotation on a tool you already trust is worth reading.", commands: [cmd("diff", "", false)] });
  }
  if (warnings.length) {
    out.push({ group: "Act on what was found", title: `Then the ${plural(warnings.length, "warning")}, the most widespread first`,
      text: `${byRule(warnings).slice(0, 3).map(([rule, list]) => `${ref(rule, "warning")} (${list.length})`).join("; ")}${byRule(warnings).length > 3 ? "; and others" : ""}. If you run the server, fix them at the source. If you only use it, write the way around each one into \`${rel(target.dir)}/skills/\`, so that agents and the next run know.`, commands: [] });
  }

  if (c.violations.length) {
    const failing = [...Map.groupBy(c.violations, (f) => f.rule).entries()].map(([rule, list]) => [rule, list[0]!.requirement!, new Set(list.map((f) => f.tool ?? "")).size] as const)
      .sort((a, b) => Number(Boolean(QUESTIONABLE[a[0]])) - Number(Boolean(QUESTIONABLE[b[0]])) || REQUIREMENTS.indexOf(a[1]) - REQUIREMENTS.indexOf(b[1]) || b[2] - a[2]);
    const doubted = failing.filter(([rule]) => QUESTIONABLE[rule]).length;
    out.push({ group: "Act on what was found", title: `Go through the style guide: ${plural(failing.length, "rule")} ${failing.length === 1 ? "is" : "are"} not followed`,
      text: `${failing.slice(0, 4).map(([rule, req, k]) => `${ref(rule, "style")} (${req.toUpperCase()}, ${plural(k, "tool")})`).join("; ")}${failing.length > 4 ? "; and others" : ""}. A violation says the listing departs from \`${rel(target.dir)}/style.md\`. It is not an error: decide per rule whether the server or the guide should change.${doubted ? ` ${doubted} of the ${failing.length} ${doubted === 1 ? "is" : "are"} marked questionable in the guide: settle ${doubted === 1 ? "that one" : "those"} in the guide before changing the server.` : ""}`, commands: [cmd("style")] });
  }

  // ---- complete
  if (!c.conformance) {
    out.push({ group: "Complete the analysis", title: "Check the protocol", text: "Sends protocol methods only and reads the login metadata. No real tool is called, so this is safe under any policy.", commands: [cmd("conformance")] });
  }
  const allowed = tools.filter((t) => p.decide(t)[0]);
  const paged = tools.some((t: Tool) => Object.keys(t.inputSchema?.properties ?? {}).some((k) => lint.SIZE_PARAM.test(k)));
  if (p.callMode === "none") {
    out.push({ group: "Complete the analysis", title: "Decide which tools may be called",
      text: `The policy's \`calls.mode\` is \`none\`, so no tool has been called and the dynamic stages have nothing to show. List the tools with the first command and read the descriptions of those that could change something. Then, in \`${policyFile}\`, set \`calls.mode\` to \`read-only\` and add every tool that writes, sends or costs money to \`calls.deny\`. The second command runs the dynamic stages.`,
      commands: [cmd("policy", "", false), `./mcp-examiner run ${id} --steps smoke,negative,pagination,report${ep}`] });
  } else if (!c.smoke.length) {
    out.push({ group: "Complete the analysis", title: "Call the tools once (smoke test)",
      text: `Calls each of the ${plural(allowed.length, "tool")} the policy allows once, with arguments from the target's fixtures or made from the schema. The run stops at the policy's \`max_calls\` and can be resumed.`, commands: [cmd("smoke")] });
  } else {
    const open = p.callMode === "read-only" ? tools.filter((t) => !p.decide(t)[0] && !denied(t.name)).map((t) => t.name).sort() : [];
    if (open.length) {
      out.push({ group: "Complete the analysis", title: `Decide on ${plural(open.length, "tool")} with no read-only mark`,
        text: `${some(open)} ${open.length === 1 ? "was" : "were"} not called: \`calls.mode\` is \`read-only\` and the server does not mark ${open.length === 1 ? "it" : "them"} readOnlyHint. Read the descriptions. In \`${policyFile}\`, add the ones that only read to \`calls.allow\` and the ones that act to \`calls.deny\`, then run the smoke test again.`,
        commands: [cmd("policy", "", false), cmd("smoke")] });
    }
    const stuck = [...sv.guessed, ...sv.unreached].sort();
    if (stuck.length) {
      out.push({ group: "Complete the analysis", title: `Give ${plural(stuck.length, "tool")} arguments that work`,
        text: `${some(stuck)} did not answer: the arguments were guessed from the schema, or waited for a value that an earlier call did not deliver. Nothing is known about their results, and the later stages leave them out. Add one working call for each to \`fixtures.json\` in \`${rel(target.dir)}/skills/\`. A fixture can take an identifier from an earlier result with \`save\`. A tool that cannot answer for this account at all is a gap to write into the skill. Then run these again; calls that already answered are kept.`,
        commands: [cmd("smoke", " --retry"), cmd("negative"), ...(paged ? [cmd("pagination")] : [])] });
    }
    if (!c.negative.length && sv.answered.length) {
      out.push({ group: "Complete the analysis", title: "Send wrong calls on purpose (negative testing)",
        text: "Takes each call that answered and repeats it with one mistake at a time: a required parameter left out, a number sent as text, a made-up identifier. Shows whether the server refuses a mistake, and whether its error tells a model what to correct.", commands: [cmd("negative")] });
    }
    if (!c.pagination.length && paged && sv.answered.length) {
      out.push({ group: "Complete the analysis", title: "Test paging",
        text: "For each tool with a page size: is the size honoured, does a cut-off list say that more exists, does the second page follow the first, what does an oversize request return.", commands: [cmd("pagination")] });
    }
  }
  if (c.worksheet) {
    out.push({ group: "Complete the analysis", title: "Fill in the review worksheet",
      text: `\`${rel(path.join(target.dataDir(c.date, ["review", c.endpoint], false), "worksheet.json"))}\` holds the listing and the rubric. Write \`judgements.json\` next to it, yourself or with a coding agent, then build the report again.`, commands: [rebuild] });
  } else if (!c.judgements) {
    out.push({ group: "Complete the analysis", title: "Have the listing read against the rubric (review)",
      text: `Eight questions per tool that rules cannot answer: is the purpose clear, do tools overlap, are side effects stated. Nothing is sent to the server. With \`--worksheet\` nothing is sent to a model either: a person or a coding agent fills in the file. Sending the listing to a model ${p.llmMode === "off" ? "needs \`llm.mode\` \`metadata\` in the policy (it is \`off\`)" : `is allowed by the policy (\`llm.mode\` is \`${p.llmMode}\`)`}; \`--estimate\` shows the size first.${p.llmHarnesses.length ? ` With \`--harness\` an agent harness the policy names (${p.llmHarnesses.join(", ")}) reads it, with no model key.` : ""}`,
      commands: [...(p.llmHarnesses.length && p.llmMode !== "off" ? [cmd("review", ` --harness ${p.llmHarnesses[0]}`)] : []), cmd("review", " --worksheet"), cmd("review", " --estimate")] });
  }
  if (!c.evals.length) {
    const tasks = target.tasks().length;
    const needResults = p.llmMode === "results" ? "The policy allows it (\`llm.mode\` is \`results\`)" : `Needs \`llm.mode\` \`results\` in the policy (it is \`${p.llmMode}\`)`;
    out.push({ group: "Complete the analysis", title: "Let a model use the tools on real questions (eval)",
      text: tasks
        ? `The target has ${plural(tasks, "task")}. A model solves them with the tools, through the policy gate, which shows whether the listing leads it to the right tool and the right answer. ${needResults}, and it needs a model key${p.llmHarnesses.length ? `, or one of the agent harnesses the policy names (${p.llmHarnesses.join(", ")}), which needs none` : ""}. Through a key it costs money: read the estimate first.`
        : `Write questions with a known answer into \`tasks.json\` in \`${rel(target.dir)}/skills/\` first. A model then solves them with the tools, which shows whether the listing leads it to the right tool. ${needResults}.`,
      commands: tasks ? [...(p.llmHarnesses.length && p.llmMode === "results" ? [cmd("eval", ` --harness ${p.llmHarnesses[0]}`, false)] : []), cmd("eval", " --estimate", false)] : [] });
  }

  // ---- keep
  if (!c.previous || !c.polls) {
    out.push({ group: "Keep it current", title: c.previous ? "Watch the tool list" : "Capture again later",
      text: c.previous
        ? "One listing is not the tool set: servers add, change and drop tools without notice. The monitor polls the list and records what moves."
        : "This is the only snapshot. Servers change their tools without notice. A later snapshot lets `diff` show what changed, and `monitor` polls the list for a while and records what moves.",
      commands: c.previous ? [`./mcp-examiner monitor ${id} --hours 1${ep}`] : [`./mcp-examiner snapshot ${id}${ep}`, `./mcp-examiner diff ${id}${ep}`, `./mcp-examiner monitor ${id} --hours 1${ep}`] });
  }
  out.push({ group: "Keep it current", title: "Write down what this run taught",
    text: `Facts that the next run or an agent should not have to find again go into \`${rel(target.dir)}/skills/\` (how to call the tools, traps, working calls) and the Known section of \`${policyFile}\`. To hand the findings to the server's owner, export them as JSON lines.`,
    commands: [cmd("findings", " --severity warning"), rebuild] });
  return out;
}

// ---------------------------------------------------------------- HTML

const esc = (x: unknown): string => String(x ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const pct = (n: number, d: number): string => (d ? `${Math.round((100 * n) / d)}%` : "n/a");
const code = (x: unknown): string => `<code>${esc(x)}</code>`;
/** Escaped text with `backticks` as code. */
const md = (s: string): string => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
const cut = (x: unknown, n: number): string => (String(x).length > n ? `${String(x).slice(0, n - 1)}…` : String(x));

const SEV_WORDS: Record<Severity, [string, string]> = { error: ["error", "errors"], warning: ["warning", "warnings"], note: ["note", "notes"] };
const sevMark = (s: Severity, text: string = s): string => `<span class="sev ${s}">${esc(text)}</span>`;
/** "1 error, 2 warnings", each with its mark; empty when there are none. */
function sevCounts(list: Finding[]): string {
  return SEVERITIES.map((s) => [s, list.filter((f) => f.severity === s).length] as const).filter(([, n]) => n).map(([s, n]) => sevMark(s, plural(n, ...SEV_WORDS[s]))).join(" ");
}

/** The mark of a style violation: the level of the rule in the guide. */
const reqMark = (r: Requirement): string => `<span class="req ${r}">${r.toUpperCase()}</span>`;
/** "MUST 12 SHOULD 3": style violations by the level of their rule, those on rules marked questionable apart; empty when there are none. */
function reqCounts(list: Finding[]): string {
  return REQUIREMENTS.flatMap((r) => {
    const of = list.filter((f) => f.requirement === r);
    const doubted = of.filter((f) => QUESTIONABLE[f.rule]).length;
    return [[r, of.length - doubted, false] as const, [r, doubted, true] as const];
  }).filter(([, k]) => k).map(([r, k, q]) => `<span class=reqs>${reqMark(r)}${q ? "<span class=doubt>questionable</span>" : ""}${plural(k, "violation")}</span>`).join("");
}
/** The mark of a rule its own guide doubts. The reason is the tooltip here; the Style guide part prints it. */
const doubtMark = (rule: string): string => (QUESTIONABLE[rule] ? `<span class=doubt title="${esc(QUESTIONABLE[rule].replace(/`/g, ""))}">questionable</span>` : "");

function table(head: string[], rows: (string | number | null)[][], cls = ""): string {
  if (!rows.length) return "<p class=dim>Nothing to show.</p>";
  return `<div class=scroll><table class="${cls}"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c ?? ""}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function tally<T>(xs: T[], key: (x: T) => string): [string, number][] {
  const m = new Map<string, number>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

type Tone = "good" | "warn" | "crit" | "idle";

/** One whole split into parts: a bar with the share in each part and the counts in the legend. A table repeats the numbers. */
function bar(label: string, parts: [string, number, Tone][]): string {
  const total = parts.reduce((n, p) => n + p[1], 0);
  const shown = parts.filter((p) => p[1] > 0);
  if (!total) return "";
  const said = shown.map(([name, n]) => `${name}: ${n} of ${total}`).join("; ");
  return `<figure class=seg><div class=track role=img aria-label="${esc(`${label}. ${said}`)}">${shown.map(([name, n, tone]) => `<span class="${tone}" style="flex:${n} 1 0" title="${esc(`${name}: ${n} of ${total} (${pct(n, total)})`)}">${n / total >= 0.08 ? pct(n, total) : ""}</span>`).join("")}</div><figcaption>${shown.map(([name, n, tone]) => `<span><i class="${tone}"></i>${esc(name)} <b>${n}</b></span>`).join("")}</figcaption></figure>`;
}

const SMOKE_STATUS: Record<string, string> = {
  ok: "answered with data", empty: "answered with an empty result", tool_error: "refused: result marked isError", rpc_error: "refused: JSON-RPC error",
  hidden_error: "failure inside a result not marked isError", http_error: "HTTP error", transport_error: "no answer (timeout or connection)",
  skipped: "not called: a value it needs was not delivered", not_called: "not called: the policy does not allow it",
};
const NEG_OUTCOMES: [string, string][] = [
  ["rejected_named", "Refused, names the problem"], ["rejected_other", "Refused, names another parameter"], ["rejected_vague", "Refused, says nothing useful"],
  ["accepted_empty", "Accepted, empty success"], ["accepted", "Accepted, with data"], ["no_answer", "No answer"],
];
const CHANNEL: Record<string, string> = { tool: "a result marked isError", protocol: "a JSON-RPC error", payload: "a failure inside a result not marked isError" };
const LEVEL_INFO: Record<Level, [string, string]> = {
  static: ["The listing", "Read from the snapshot. Nothing was called."],
  conformance: ["The protocol", "Protocol methods were sent. No real tool was called."],
  dynamic: ["The tools, when called", "Measured by calling tools through the policy gate."],
  "model-review": ["Judgements of the listing", "Opinions of a reviewer who read the listing, each with a quote. These are not measurements: another reviewer may disagree."],
  eval: ["A model using the tools", "What a model did when it was given tasks and the tools."],
};

function evidence(x: Json): string {
  if (x === null || x === undefined || x === "") return "";
  const flat = (v: Json): boolean => v === null || typeof v !== "object";
  if (Array.isArray(x) && x.every((v) => flat(v) || (Array.isArray(v) && v.every(flat)))) return x.map((v) => code(cut(Array.isArray(v) ? v.join(": ") : v, 120))).join(" ");
  return typeof x === "string" ? `<span class=quote>${esc(cut(x, 320))}</span>` : code(cut(JSON.stringify(x), 320));
}

export function build(target: Target, endpoint: string, date: string): { file: string; data: Collected; steps: Step[]; unexplained: string[] } {
  const c = collect(target, endpoint, date);
  const p = target.policy;
  const st = stages(c);
  const todo = steps(target, c);
  const sv = smokeView(c.smoke);
  const tools = c.snap?.tools ?? [];
  const toolIndex = new Map(tools.map((t, i) => [t.name, i]));
  /** The command of a stage for this target, endpoint and date. A snapshot, a monitor run and an eval are always of now. */
  const stageCmd = (id: string): string => {
    const first = Object.keys(target.policy.endpoints)[0];
    const dated = !["snapshot", "monitor", "eval", "run"].includes(id) && date !== TODAY;
    return `./mcp-examiner ${id} ${target.id}${endpoint !== first ? ` --endpoint ${endpoint}` : ""}${dated ? ` --date ${date}` : ""}${madeWith(c, id, target.policy.llmHarnesses)}`;
  };
  const tlink = (name: string | null): string => (name === null ? "<span class=dim>whole endpoint</span>" : toolIndex.has(name) ? `<a href="#t-${toolIndex.get(name)}">${code(name)}</a>` : code(name));
  const n = (s: Severity) => c.findings.filter((f) => f.severity === s).length;
  const sheets: string[] = [];
  const sheet = (id: string, heading: string, body: string) => sheets.push(`<section class=sheet id="${id}"><h2>${esc(heading)}</h2>${body}</section>`);

  // ---- summary
  const ran = st.filter((s) => s.state !== "not run").length;
  const flagged = new Set(c.findings.filter((f) => f.tool && f.severity !== "note").map((f) => f.tool)).size;
  const allowed = tools.filter((t) => p.decide(t)[0]).length;
  const lead = n("error") ? `Start with the ${plural(n("error"), "error")}.` : n("warning") ? "No errors were found." : "No errors or warnings were found by the stages that ran.";
  const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
  const stageAnchor = (id: string) => (id === "lint" ? "static" : id === "style" ? "style" : `s-${id}`);
  const total = c.findings.length;
  const checkedRules = c.coverage.filter((r) => r.state === "checked");
  const failingRules = checkedRules.filter((r) => r.failing);
  const doubtedCount = c.violations.filter((f) => QUESTIONABLE[f.rule]).length;
  /** A summary tile. `share` draws a bar under the number, `ring` a ring beside it, `pips` one mark per stage. */
  const tile = (label: string, value: string | number, sub: string, o: { to: string; sev?: Severity; share?: number; ring?: [number, string]; pips?: Stage[] }) => {
    const bar = o.share === undefined ? "" : `<div class=meter title="${esc(`${value} of ${plural(total, "finding")}: ${o.share}%`)}"><i class="${o.sev ?? ""}" style="width:${o.share ? Math.max(o.share, 2) : 0}%"></i></div>`;
    const pips = o.pips ? `<div class=pips>${o.pips.map((x) => `<a href="#${stageAnchor(x.id)}" class="${x.state === "not run" ? "none" : x.state}" title="${esc(`${x.name}: ${x.state}${x.here ? `. ${x.here}` : ""}${x.state === "not run" ? ". Nothing is known here yet; see What to do next." : ""}`)}"></a>`).join("")}</div>` : "";
    const ring = o.ring ? `<div class=ring style="--p:${o.ring[0]};--c:var(--${o.ring[1]})" title="${esc(`${value} ${sub}: ${o.ring[0]}%`)}"><span>${o.ring[0]}%</span></div>` : "";
    const tag = o.pips ? "div" : "a";
    return `<${tag} class="tile${o.sev ? ` ${o.sev}` : ""}"${o.pips ? "" : ` href="#${o.to}"`}${o.sev ? ` data-only="${o.sev}"` : ""}><div class=tx><div class=k>${o.sev ? sevMark(o.sev, label) : o.pips ? `<a href="#${o.to}">${esc(label)}</a>` : esc(label)}</div><div class=v>${value}</div>${bar}${pips}<div class=s>${esc(sub)}</div></div>${ring}</${tag}>`;
  };
  const sevTile = (s: Severity, label: string, sub: string) => tile(label, n(s), total ? `${sub}, ${n(s) && !pct(n(s), total) ? "under 1" : pct(n(s), total)}% of findings` : sub, { to: "findings", sev: s, share: pct(n(s), total) });
  const stateMark = (s: State) => `<span class="st ${s === "not run" ? "none" : s}">${s}</span>`;
  const g = grade(c);
  const tone = (l: string | null) => (l === null ? "idle" : l <= "B" ? "good" : l <= "D" ? "warn" : "crit");
  const gradeBlock = `<div class=grade style="--c:var(--${tone(g.letter)})"><div class=letter title="${esc(gradeText(g))}">${g.letter ?? "–"}</div><div class=gtx>
<p>${g.letter ? `<b>Grade ${g.letter}</b> · ${g.score} of 100 · ${esc(g.basis)}${g.held ? ` · held at ${HELD_AT} by ${plural(g.errors, "error")}` : ""}` : "<b>No grade</b> · nothing measured on this date"}</p>
${table(["Area", "Score", "Grade", "From", "In the grade"], g.areas.map((a) => [`<a href="#${a.id === "static" ? "static" : `s-${a.id === "dynamic" ? "smoke" : a.id === "model-review" ? "review" : a.id}`}">${esc(a.name)}</a>`, a.score ?? "–", a.letter ? `<b>${a.letter}</b>` : "–", esc(a.basis), a.counted ? (a.score === null ? "not run" : "yes") : "no, judged"]), "num")}
<p class=dim title="${esc(`${GRADES.map(([min, l]) => `${l} from ${min}`).join(", ")}. A tool counts once. Notes and style violations take nothing.`)}">Score: 100 less the share of tools with a measured error or warning.</p>
</div></div>`;
  sheet("top", "Summary", `
<p class=lead>${c.snap ? `${plural(tools.length, "tool")} listed by ${code(c.snap.server_info?.name ?? "an unnamed server")}, protocol ${esc(c.snap.protocol_version)}.` : "No snapshot of this endpoint yet."} ${ran} of ${st.length} stages ran. ${lead}</p>
${gradeBlock}
<div class=tiles>
${sevTile("error", "Errors", "broken or unsafe")}
${sevTile("warning", "Warnings", "likely to mislead an agent")}
${sevTile("note", "Notes", "good to know")}
${tile("Tools with an error or warning", flagged, `of ${tools.length} listed`, { to: "tools", ...(tools.length ? { ring: [pct(flagged, tools.length), flagged ? "crit" : "good"] as [number, string] } : {}) })}
${tile("Tools that answered a call", c.smoke.length ? sv.answered.length : "–", c.smoke.length ? `of ${allowed} the policy allows` : "no tool was called", { to: "s-smoke", ...(c.smoke.length && allowed ? { ring: [pct(sv.answered.length, allowed), "good"] as [number, string] } : {}) })}
${tile("Stages that ran", ran, `of ${st.length}; point at a mark for its stage`, { to: "ran", pips: st })}
${c.style ? tile("Style guide violations", c.violations.length, `${failingRules.length} of ${plural(checkedRules.length, "checked rule")} not followed${doubtedCount ? `; ${doubtedCount} on rules marked questionable` : "; counted apart"}`, { to: "style", ...(checkedRules.length ? { ring: [pct(failingRules.length, checkedRules.length), "dim"] as [number, string] } : {}) }) : ""}
</div>
<h3 id=ran>What ran</h3>
${table(["Stage", "State", "What it does, and its command", "On this date", "Findings"], st.map((s) => [`<a href="#${stageAnchor(s.id)}"><b>${esc(s.name)}</b></a>`, stateMark(s.state), `${esc(s.does)}<code class=stagecmd>${esc(stageCmd(s.id))}</code>`, s.here ? esc(s.here) : "<span class=dim>–</span>", s.state === "not run" ? "<span class=dim>–</span>" : (s.id === "style" ? reqCounts(s.findings) : sevCounts(s.findings)) || `<span class=dim>${s.id === "snapshot" ? "listing stored for the other stages" : "none found"}</span>`]), "stages")}
<p class=dim>Each row gives the command of its stage for this target, endpoint and date. The review and the eval carry the harness and model their records name. All mechanical stages in one go: <code>${esc(stageCmd("run"))}</code>. This page: <code>${esc(stageCmd("report"))}</code>.</p>
<p class=dim>"None found" means the checks this stage made found nothing. It is not a pass of the server: a stage sees only what it checks, and a stage marked partly left tools or checks out. A stage that did not run has no findings, and nothing is known there yet. The snapshot only stores the listing; lint and the style guide check it.</p>`);

  // ---- next
  // A step's text names rules and tools; each becomes a link to its card or its row where the report has one.
  const stepText = (text: string): string => md(text)
    .replace(/\[([^\]]+)\]\((#[^)\s]+)\)/g, (_, words: string, to: string) => `<a href="${to}">${words}</a>`)
    .replace(/<code>([^<]+)<\/code>/g, (all, name: string) => (toolIndex.has(name) ? `<a href="#t-${toolIndex.get(name)}">${all}</a>` : all));
  let number = 0;
  const groups = Map.groupBy(todo, (s) => s.group);
  sheet("next", "What to do next", `${[...groups.entries()].map(([group, list]) => `<h3>${esc(group)}</h3><ol class=steps start="${number + 1}">${list.map((s) => {
    number++;
    return `<li><b>${esc(s.title)}</b><p>${stepText(s.text)}</p>${s.commands.length ? `<pre class=cmd>${s.commands.map(esc).join("\n")}</pre>` : ""}</li>`;
  }).join("")}</ol>`).join("")}
<p class=dim>Stage data is kept per day. ${date === TODAY ? `These commands add to this report while it is still ${esc(date)}. On a later day they start that day's data: add <code>--date ${esc(date)}</code> to keep adding here, or run <code>./mcp-examiner run ${esc(target.id)}</code> for a fresh report.` : `The commands carry <code>--date ${esc(date)}</code> so that they add to this report. For a fresh one, run <code>./mcp-examiner run ${esc(target.id)}</code>.`} Run <code>./mcp-examiner</code> alone for every command and option.</p>`);

  // ---- findings
  const unexplained = new Set<string>();
  const order: Record<Severity, number> = { error: 0, warning: 1, note: 2 };
  const ruleCard = (rule: string, list: Finding[]): string => {
    const req = list[0]!.requirement;
    const s = req ? "style" : list[0]!.severity;
    const ex = explain(rule);
    if (!ex) unexplained.add(rule);
    const names = [...new Set(list.map((f) => f.tool).filter((t): t is string => Boolean(t)))];
    const where = names.length ? plural(names.length, "tool") : "whole endpoint";
    const sameMessage = new Set(list.map((f) => f.message)).size === 1;
    const anyEvidence = list.some((f) => evidence(f.evidence));
    const guide = c.style?.rules.find((r) => `style-${r.id}` === rule);
    const judged = guide ? `<p class=dim>Rule ${code(guide.id)} of <a href="#style">${esc(c.style!.name)}</a>, level ${guide.level.toUpperCase()}.${list[0]!.source !== "style" ? ` Judged by ${code(list[0]!.source)}: an opinion, read the quote before acting on it.` : ""}</p>`
      : /^(model|agent|harness):/.test(list[0]!.source) ? `<p class=dim>Judged by ${code(list[0]!.source)}. An opinion: read the quote before acting on it.</p>` : "";
    const exp = ex ? `<dl class=exp><dt>Why it matters</dt><dd>${md(ex.why)}</dd>${ex.fix ? `<dt>${ex.use ? "If you run the server" : "What to change"}</dt><dd>${md(ex.fix)}</dd>` : ""}${ex.use ? `<dt>${ex.fix ? "If you only use it" : "What to do"}</dt><dd>${md(ex.use)}</dd>` : ""}</dl>` : "";
    const values = list.flatMap((f) => (Array.isArray(f.evidence) && f.evidence.every((v: Json) => typeof v === "string") ? (f.evidence as string[]) : []));
    const common = list.length >= 6 ? tally(values, (v) => v).filter(([, k]) => k > 1).slice(0, 8) : [];
    const most = common.length ? `<p class=common><span class=dim>Most often:</span> ${common.map(([v, k]) => `${code(cut(v, 60))} ${k}`).join(" · ")}</p>` : "";
    let seen: string;
    if (sameMessage && !anyEvidence) seen = `<p class=found>${esc(list[0]!.message)}</p>${names.length ? `<p class=chips>${names.map((t) => tlink(t)).join(" ")}</p>` : ""}`;
    else if (sameMessage) seen = `<p class=found>${esc(list[0]!.message)}</p>${most}${table(["Seen on", "Evidence"], list.map((f) => [tlink(f.tool), evidence(f.evidence)]))}`;
    else seen = table(["Seen on", "What was found", ...(anyEvidence ? ["Evidence"] : [])], list.map((f) => [tlink(f.tool), esc(f.message), ...(anyEvidence ? [evidence(f.evidence)] : [])]));
    return `<details class=rule id="r-${esc(rule)}-${s}" data-sev="${s}" data-text="${esc(`${rule} ${ex?.title ?? ""} ${names.join(" ")}`.toLowerCase())}"${s === "error" ? " open" : ""}><summary>${req ? reqMark(req) : sevMark(list[0]!.severity)}<span class=rt>${md(ex?.title ?? rule)}${doubtMark(rule)}</span><span class=cnt>${esc(where)}</span>${code(rule)}</summary><div class=body>${QUESTIONABLE[rule] ? `<p class=doubtnote><b>Marked questionable in the guide.</b> ${md(QUESTIONABLE[rule])}</p>` : ""}${exp}${judged}<h4>Where it was seen</h4>${seen}</div></details>`;
  };
  const levelRan: Record<Level, boolean> = {
    static: Boolean(c.snap), conformance: Boolean(c.conformance), dynamic: c.smoke.length + c.negative.length + c.pagination.length + c.polls > 0,
    "model-review": Boolean(c.judgements), eval: c.evals.length > 0,
  };
  const findingsHtml = LEVELS.map((level) => {
    const list = c.findings.filter((f) => f.level === level);
    const [name, how] = LEVEL_INFO[level];
    const cards = [...Map.groupBy(list, (f) => `${f.severity}\t${f.rule}`).values()]
      .sort((a, b) => order[a[0]!.severity] - order[b[0]!.severity] || new Set(b.map((f) => f.tool)).size - new Set(a.map((f) => f.tool)).size || (a[0]!.rule < b[0]!.rule ? -1 : 1))
      .map((group) => ruleCard(group[0]!.rule, group)).join("");
    const body = !levelRan[level] ? `<p class=dim>Not run, so nothing is known here. See <a href="#next">what to do next</a>.</p>` : cards || "<p class=dim>No findings.</p>";
    return `<div class=level id="${level}"><h3>${esc(name)} <span class=levelcount>${levelRan[level] ? sevCounts(list) || "<span class=dim>no findings</span>" : "<span class=dim>not run</span>"}</span></h3><p class=dim>${esc(how)}</p>${body}</div>`;
  }).join("");
  sheet("findings", "Findings", `
<p>One row per rule. Open a row for why it matters, what to do, and every tool it was seen on. A finding is one rule on one tool, or on the endpoint as a whole.</p>
<div class=legend>
<div>${sevMark("error")}<span>Broken or unsafe. Fix it, or keep agents away from it.</span></div>
<div>${sevMark("warning")}<span>Likely to make an agent call wrongly or misread an answer.</span></div>
<div>${sevMark("note")}<span>Good to know. Costs clarity or tokens, seldom breaks anything.</span></div>
</div>
<div class=toolbar id=bar hidden>
<input id=q type=search placeholder="Filter by tool or rule" aria-label="Filter by tool or rule">
${SEVERITIES.map((s) => `<label><input type=checkbox value="${s}" checked> ${SEV_WORDS[s][1]}</label>`).join("")}
<button id=open type=button>Open all</button><button id=shut type=button>Close all</button><span class=dim id=shown></span>
</div>
${findingsHtml}`);

  // ---- stage details
  const detail: string[] = [];
  const stage = (id: string, body: string) => {
    const s = st.find((x) => x.id === id)!;
    detail.push(`<div class=stage id="s-${id}"><h3>${esc(s.name)} ${stateMark(s.state)}</h3><p class=dim>${esc(s.does)}</p>${body}</div>`);
  };
  const notRun = "<p class=dim>Not run on this date. See <a href=\"#next\">what to do next</a>.</p>";
  if (c.snap) {
    const s = lint.surface(c.snap);
    stage("snapshot", table(["Measure", "Count", "Share of tools"], [
      ["Tools", s.tools, ""], ["with annotations", s.with_annotations, pct(s.with_annotations, s.tools)], ["marked readOnlyHint", s.read_only_hint, pct(s.read_only_hint, s.tools)],
      ["with an outputSchema", s.with_output_schema, pct(s.with_output_schema, s.tools)], ["with a title", s.with_title, pct(s.with_title, s.tools)],
      ["Parameters in all", s.parameters, ""], ["Prompts", s.prompts ?? "not declared", ""], ["Resources", s.resources ?? "not declared", ""], ["Server instructions, characters", s.instructions_characters, ""],
    ], "num"));
  } else stage("snapshot", notRun);
  if (c.diff) {
    const d = c.diff;
    const names = (xs: string[]) => (xs.length ? xs.slice(0, 12).map(code).join(" ") + (xs.length > 12 ? ` and ${xs.length - 12} more` : "") : "<span class=dim>none</span>");
    stage("diff", table(["Since the snapshot of " + c.previous, "Tools"], [
      ["Added", names(d.added)], ["Removed", names(d.removed)], ["Renamed", names(d.renamed.map((r: Json) => `${r.from} → ${r.to}`))], ["Changed", names(d.changed.map((x: Json) => `${x.tool} (${x.fields.join(", ")})`))],
      ["Server instructions", d.instructions_changed ? "changed" : "unchanged"],
    ]));
  } else stage("diff", "<p class=dim>There is one snapshot of this endpoint, so there is nothing to compare yet.</p>");
  if (c.conformance) {
    const o = c.conformance.observations;
    stage("conformance", table(["Check", "Observed"], [
      ["Protocol version", `asked ${code(o.initialize?.requested_version)}, negotiated ${code(o.initialize?.negotiated_version)}`],
      ["Capabilities declared", esc((o.initialize?.capabilities ?? []).join(", ") || "none")],
      ["ping", o.ping?.ok ? "answered" : "not answered"],
      ["Unknown method", `error code ${code(o.unknown_method?.error_code)}`],
      ["Unknown tool", o.unknown_tool?.skipped ? `not asked: ${esc(o.unknown_tool.skipped)}` : o.unknown_tool?.is_error_result ? "result with isError" : `JSON-RPC error ${code(o.unknown_tool?.error_code)}`],
      ...Object.entries(o.lists ?? {}).map(([k, v]: [string, Json]): string[] => [`${k}/list`, `${v.declared ? "declared" : "not declared"}, ${v.answered ? `${v.items} items in ${v.pages} page(s)` : `fails with ${v.error_code}`}`]),
      ...(o.authorization ? [["Authorization", o.authorization.error ? esc(o.authorization.error) : `issuer ${code(o.authorization.issuer)}, dynamic registration ${o.authorization.dynamic_client_registration ? "yes" : "no"}, device grant ${o.authorization.device_authorization_grant ? "yes" : "no"}`]] : []),
    ]));
  } else stage("conformance", notRun);
  if (sv.calls) {
    const called = c.smoke.filter((r) => !["skipped", "not_called"].includes(r.status));
    const secs = called.map((r) => r.seconds).filter((x) => typeof x === "number");
    const checked = called.filter((r) => r.contract?.checked);
    const silent = [...sv.best.values()].filter((r) => !ANSWERED.includes(r.status) && r.status !== "not_called").sort((a, b) => (a.tool < b.tool ? -1 : 1));
    stage("smoke", `
<p>${plural(sv.calls, "call")} to ${plural(sv.best.size - sv.notCalled.length - sv.unreached.length, "tool")}. Median ${quantile(secs, 0.5) ?? "n/a"} s, 90th percentile ${quantile(secs, 0.9) ?? "n/a"} s.${checked.length ? ` ${checked.length} results were checked against an outputSchema; ${checked.filter((r) => r.contract.violations.length).length} do not conform.` : ""}</p>
${bar("Tools by what the smoke test learned", [["Answered", sv.answered.length, "good"], ["Refused a guessed call", sv.guessed.length + sv.unreached.length, "warn"], ["Failed a call that should work", sv.failed.length, "crit"], ["Not called (policy)", sv.notCalled.length, "idle"]])}
${table(["What happened to each planned call", "Planned calls"], tally(c.smoke, (r) => r.status).map(([k, v]) => [esc(SMOKE_STATUS[k] ?? k), v]), "num")}
${table(["Arguments came from", "Calls"], tally(called, (r) => r.argument_source ?? "?").map(([k, v]) => [esc(k), v]), "num")}
${silent.length ? `<details class=more><summary>${plural(silent.length, "tool")} that did not answer</summary>${table(["Tool", "Result of the call", "Arguments came from"], silent.map((r) => [tlink(r.tool), esc(SMOKE_STATUS[r.status] ?? r.status), esc(r.argument_source ?? "–")]))}</details>` : ""}`);
  } else stage("smoke", p.callMode === "none" ? "<p class=dim>No tool was called: the policy's <code>calls.mode</code> is <code>none</code>. See <a href=\"#next\">what to do next</a>.</p>"
    : c.smoke.length ? `<p class=dim>No tool was called: the policy allows none of the ${plural(sv.notCalled.length, "listed tool")}. The reasons are under <a href="#policy">Policy in force</a>.</p>` : notRun);
  const leftOut = c.skipped.length ? table(["Tools left out because", "Tools"], tally(c.skipped, (s) => String(s.why).replace(/\s*\(.*\)$/, "")).map(([why, v]) => [esc(why), v]), "num") : "";
  if (c.negative.length) {
    const k = (o: string) => c.negative.filter((x) => x.outcome === o).length;
    const byKind = Map.groupBy(c.negative, (x) => x.kind as string);
    stage("negative", `
<p>${plural(c.negative.length, "wrong call")} on ${plural(new Set(c.negative.map((x) => x.tool)).size, "tool")}, one mistake in each. A refusal that names the problem is what lets a model correct itself.</p>
${bar("Wrong calls by how the server answered", [["Refused, names the problem", k("rejected_named"), "good"], ["Refused, unclear", k("rejected_other") + k("rejected_vague"), "warn"], ["Accepted", k("accepted") + k("accepted_empty"), "crit"], ["No answer", k("no_answer"), "idle"]])}
${table(["Mistake", ...NEG_OUTCOMES.map(([, label]) => label), "Cases"], [...byKind.entries()].sort((a, b) => b[1].length - a[1].length).map(([kind, list]) => [esc(kind), ...NEG_OUTCOMES.map(([o]) => list.filter((x) => x.outcome === o).length || ""), list.length]), "matrix")}
${table(["A refusal arrived as", "Cases"], tally(c.negative.filter((x) => x.channel), (x) => x.channel).map(([ch, v]) => [esc(CHANNEL[ch] ?? ch), v]), "num")}
${leftOut}`);
  } else stage("negative", c.skipped.length ? `<p class=dim>No wrong call was sent: a mistake is only tried on a call that answered with data.</p>${leftOut}` : notRun);
  if (c.pagination.length) {
    const tested = c.pagination.filter((r) => !r.left_out);
    stage("pagination", `
<p>${plural(c.pagination.length, "tool")} ${c.pagination.length === 1 ? "takes" : "take"} a page size; ${tested.length || "none"} could be tested.</p>
${tested.length ? table(["When a list is cut off, the answer says", "Tools"], tally(tested, (r) => r.says_more).map(([k, v]) => [esc(k), v]), "num") : ""}
${tested.length ? table(["An oversize request", "Tools"], tally(tested, (r) => r.over_result).map(([k, v]) => [esc(k), v]), "num") : ""}
${c.pagination.some((r) => r.left_out) ? table(["Tools left out because", "Tools"], tally(c.pagination.filter((r) => r.left_out), (r) => r.left_out).map(([k, v]) => [esc(k), v]), "num") : ""}
${tested.length ? `<details class=more><summary>Each tested tool</summary>${table(["Tool", "Size parameter", "Page size", "A cut-off list says", "Second page", "Oversize request"], tested.map((r) => [tlink(r.tool), code(r.size_parameter), r.honours_size ? "honoured" : "ignored", esc(r.says_more), esc(r.next_page ?? "–"), esc(`${r.over_asked} asked: ${r.over_result}`)]))}</details>` : ""}`);
  } else stage("pagination", notRun);
  stage("monitor", c.polls ? `<p>${plural(c.polls, "poll")} of tools/list.</p>` : notRun);
  if (c.judgements) {
    const j = c.judgements;
    stage("review", `<p>Reviewer ${code(j.reviewer)} (${esc(who(String(j.reviewer ?? "reviewer:unknown")))}) judged ${plural(j.tools?.length ?? 0, "tool")}${j.snapshot ? ` of the snapshot of ${esc(j.snapshot)}` : ""}${j.not_judged?.length ? `; ${j.not_judged.length} were not judged` : ""}. The reviewer also said what each tool does, which is checked against the policy gate.</p>
${table(["Effect the reviewer saw", "Tools"], tally(j.tools ?? [], (t: Json) => t.effect).map(([k, v]) => [code(k), v]), "num")}`);
  } else stage("review", c.worksheet ? "<p class=dim>A worksheet was written and has no judgements yet. See <a href=\"#next\">what to do next</a>.</p>" : notRun);
  if (c.evals.length) {
    const s = evals.summary(c.evals);
    const r = (x: number | null) => (x === null ? "n/a" : `${Math.round(100 * x)}%`);
    stage("eval", table(["Measure", "Value"], [
      ["Runs", `${s.runs} over ${s.tasks} tasks`],
      ["Who solved the tasks", esc(s.models.map(who).join("; "))],
      ...((): Json[][] => {
        const clients = [...new Set(c.evals.map((x) => x.harness_client).filter(Boolean).map((x: Json) => `${x.name} ${x.version}`))];
        const graders = [...new Set(c.evals.map((x) => /^rubric \(model:(.+)\)$/.exec(String(x.grader))?.[1]).filter(Boolean) as string[])];
        return [...(clients.length ? [["Harness, as it named itself to the server", esc(clients.join(", "))]] : []), ...(graders.length ? [["Who graded the rubric tasks", esc(graders.map(who).join("; "))]] : [])];
      })(),
      ["Task success rate", `${r(s.task_success_rate)} of ${s.graded} graded runs`],
      ["Tool selection accuracy (first call)", `${r(s.tool_selection_accuracy)} of ${s.selection_graded} runs`],
      ["Mean tool calls per run", s.mean_tool_calls?.toFixed(1) ?? "n/a"],
      ["Runs with a tool error", s.runs_with_tool_errors], ["Runs that declined", s.declined],
      ["Runs served by another model than asked", s.served_by_other_model],
      ["How the tools were offered", s.tools_modes.map((m: string) => (m === "search" ? "by a tool search" : m === "harness" ? `by an agent harness (${(s.harnesses ?? []).join(", ")}), in its own way` : "every definition up front")).join("; ")],
      ...(s.searches ? [["Searches", s.searches], ["Runs where a search loaded an expected tool", s.search_found_expected_rate === null ? "n/a" : r(s.search_found_expected_rate)]] : []),
      ["Tokens", s.runs_without_token_counts === s.runs ? "not known: a harness does not report them here" : `${s.tokens.toLocaleString("en-US")}${s.cached_input_tokens ? `, ${s.cached_input_tokens.toLocaleString("en-US")} of the input from the cache` : ""}${s.runs_without_token_counts ? `; ${s.runs_without_token_counts} harness runs not counted` : ""}`],
    ]));
  } else stage("eval", notRun);

  // ---- overlap: the measure and the judgement, side by side
  if (c.snap) {
    const judgedRules = ["tool-overlap", ...style.overlapRules(c.style)];
    const measured = new Map(c.findings.filter((f) => f.rule === "tools-read-alike" && f.tool).map((f) => [f.tool!, f]));
    const judged = Map.groupBy([...c.findings, ...c.violations].filter((f) => judgedRules.includes(f.rule) && f.tool), (f) => f.tool!);
    const reviewed = Boolean(c.judgements);
    // The reviewer's verdict on each pair the measure names: what makes a measured tool overlap, or tells it apart.
    const verdicts: Json[] = Array.isArray(c.judgements?.pairs) ? c.judgements.pairs.filter((p: Json) => measured.has(p.a) && measured.has(p.b)) : [];
    const pairsOf = (t: string) => verdicts.filter((p) => p.a === t || p.b === t);
    // "variants" is redundancy too: the same tool written once per object. It is told apart from overlap in the text.
    const saysOverlap = (t: string) => judged.has(t) || pairsOf(t).some((p) => p.verdict === "overlap" || p.verdict === "variants");
    const notRead = new Set<string>(Array.isArray(c.judgements?.not_judged) ? c.judgements.not_judged : []);
    const names = [...new Set([...measured.keys(), ...judged.keys()])];
    const kind = (t: string) => (measured.has(t) && saysOverlap(t) ? 0 : measured.has(t) ? 1 : 2);
    /** Why a measured tool has no judgement of overlap, when the reviewer was not asked about its pairs. */
    const whyNot = (t: string): string => {
      if (!reviewed) return "<span class=dim>not run</span>";
      if (notRead.has(t)) return "<span class=dim>The reviewer returned nothing for this tool.</span>";
      return `<span class=dim>Read by the reviewer and not named. It was not asked about this pair, so no reason is recorded; <code>./mcp-examiner review ${esc(target.id)} --pairs</code> asks.</span>`;
    };
    const pairCell = (t: string): string => pairsOf(t).map((p) => {
      const other = p.a === t ? p.b : p.a;
      // The two passes are separate judgements and can still disagree; then the row says so.
      const against = p.verdict === "distinct" && (judged.get(t) ?? []).some((f) => { const text = `${typeof f.evidence === "string" ? f.evidence : JSON.stringify(f.evidence ?? "")} ${f.message}`; return text.includes(other) || text.includes(other.split("__").at(-1)!); });
      return `<div class=pv>${against ? `<div class=clash>The reviewer disagrees with itself here: the finding above names this tool, and side by side it called the two distinct.</div>` : ""}<b>${esc(p.verdict === "overlap" ? "Overlaps with" : p.verdict === "variants" ? "A variant of" : p.verdict === "distinct" ? "Distinct from" : "Unclear against")}</b> ${slink(other)}<div class=why>${esc(cut(String(p.reason ?? ""), 220))}</div></div>`;
    }).join("");
    const top = (t: string) => Number(String((measured.get(t)?.evidence as string[] | undefined)?.[0] ?? "").split(" ").at(-1) ?? 0);
    names.sort((a, b) => kind(a) - kind(b) || top(b) - top(a) || (a < b ? -1 : 1));
    const k = (x: number) => names.filter((t) => kind(t) === x).length;
    // the part of a name after a server prefix, so that the table fits; the whole name is the tooltip
    const slink = (name: string) => (toolIndex.has(name) ? `<a href="#t-${toolIndex.get(name)}" title="${esc(name)}">${code(name.split("__").at(-1)!)}</a>` : code(name));
    sheet("overlap", "Tool overlap", `
<p>Two tools that could answer the same request leave a model little to choose by. Two measures look for that, and they see different things. Names are shown without their server prefix; point at one for the whole name.</p>
<div class=legend>
<div><span class=sev><b>Measured</b></span><span>${md(title("tools-read-alike"))}: the description and the parameter names are close to those of another tool. Counted from the words, no model. Misses tools that do the same thing in other words.</span></div>
<div><span class=sev><b>Judged</b></span><span>${reviewed ? `A reviewer (${code(String(c.judgements.reviewer ?? "unknown"))}) read the listing and named tools that overlap. An opinion: it can see purpose, and it can be wrong.` : `Not done yet: the review has not run. See <a href="#next">what to do next</a>.`}</span></div>
</div>
${names.length ? `<p>${plural(names.length, "tool")} of ${tools.length} ${names.length === 1 ? "is" : "are"} named by at least one measure${reviewed ? `: <b>${k(0)}</b> by both, <b>${k(1)}</b> only measured, <b>${k(2)}</b> only judged. A tool named by both is the strongest case. One that is only measured may read alike and still differ; one that is only judged overlaps in purpose under other words.` : `. Only the measure has run.`}</p>${reviewed ? `<p>${verdicts.length ? `The reviewer was also asked about each of the ${plural(verdicts.length, "pair")} the measure names: ${["overlap", "variants", "distinct", "unclear"].map((v) => `<b>${verdicts.filter((p) => p.verdict === v).length}</b> ${v}`).join(", ")}. Overlap: an agent could pick either. Variants: easy to tell apart, but the same operation for another kind of object, so one tool with an argument would do. Distinct: they do different things. Its reason is in the last column.` : `A reviewer records what it finds wrong, so a tool it did not name carries no reason. Asking it about each pair the measure names gives one.`}</p>` : ""}
${table(["Tool", "Named by", "Measured: reads like (score 0 to 1)", "Judged"], names.map((t) => [
      slink(t),
      ["both", "measured only", "judged only"][kind(t)]!,
      measured.has(t) ? (measured.get(t)!.evidence as string[]).map((e) => { const [other, score] = [e.split(" ").slice(0, -1).join(" "), e.split(" ").at(-1)]; return `${slink(other)} ${esc(score ?? "")}`; }).join("<br>") : "<span class=dim>–</span>",
      `${judged.has(t) ? judged.get(t)!.map((f) => `<a href="#r-${esc(f.rule)}-${f.requirement ? "style" : f.severity}">${md(title(f.rule))}</a><div class=why>${esc(cut(typeof f.evidence === "string" ? f.evidence : f.message, 160))}</div>`).join("") : ""}${pairCell(t)}` || whyNot(t),
    ]), "overlap")}` : `<p class=dim>No tool is named by ${reviewed ? "either measure" : "the measure"}.</p>`}`);
  }
  if (c.style) {
    const stateText: Record<string, string> = { checked: "checked", "not run": "waits for the smoke test", "needs a reader": "needs a reader (review)", "not checked": "no check yet" };
    const count = (s: string) => c.coverage.filter((r) => r.state === s).length;
    const failing = c.coverage.filter((r) => r.state === "checked" && r.failing);
    const doubtedRules = c.coverage.filter((r) => QUESTIONABLE[`style-${r.rule.id}`]);
    const resultOf = (r: style.Row): string => {
      const id = `style-${r.rule.id}`;
      const hits = c.violations.filter((f) => f.rule === id);
      return r.state !== "checked" ? `<span class=dim>${esc(stateText[r.state]!)}</span>`
        : r.failing ? `<a href="#r-${id}-style">${hits.some((f) => f.tool) ? `${plural(r.failing, "tool")} ${r.failing === 1 ? "departs" : "depart"}` : "not followed"}</a>` : `<span class="st done">passes</span>`;
    };
    sheet("style", "Style guide", `
<p>${esc(c.style.name)}, from <code>${esc(rel(c.style.file))}</code>${c.style.source ? ` (<a href="${esc(c.style.source)}" rel="noopener noreferrer">source document</a>)` : ""}: the target's own rules for what a model sees. A tool that departs from a rule is a style violation. Violations are counted here, apart from the errors, warnings and notes above: a guide is a convention, and departing from it breaks nothing by itself. MUST, SHOULD and MAY are the guide's own levels.</p>
<p>${reqCounts(c.violations) || "No violations."}</p>${doubtedRules.length ? `<p>${plural(doubtedRules.length, "rule")} of the guide ${doubtedRules.length === 1 ? "is" : "are"} marked <span class=doubt style="margin-left:0">questionable</span>: the guide itself doubts the rule or its level, for the reason given <a href="#style-doubt">below</a>. Such a rule is still checked, and its violations are counted apart.</p>` : ""}
<p>${plural(c.coverage.length, "rule")}: ${count("checked")} checked on this date, ${failing.length} of them not followed. ${count("needs a reader")} need a reader, ${count("not run")} wait for the smoke test, ${count("not checked")} have no check yet. A rule that was not checked is not a pass.</p>
${table(["Rule", "Level", "Checked", "Result", "What it asks"], c.coverage.map((r) => {
      return [code(r.rule.id), `${reqMark(r.rule.level as Requirement)}${doubtMark(`style-${r.rule.id}`)}`, esc(r.how === "listing" ? "from the listing" : r.how === "calls" ? "by calling" : r.how === "other rules" ? "by the examiner's own rules" : r.how === "reader" ? "by a reader" : "not checked"), resultOf(r), md(r.rule.title)];
    }))}
${doubtedRules.length ? `<h3 id=style-doubt>Rules marked questionable</h3>
<p class=dim>What the guide says against its own rule. Decide these in the guide: change the rule or its level, or remove the mark.</p>
${table(["Rule", "Level", "Why it is in doubt", "Result"], doubtedRules.map((r) => [code(r.rule.id), reqMark(r.rule.level as Requirement), md(QUESTIONABLE[`style-${r.rule.id}`]!), resultOf(r)]), "doubts")}` : ""}
<h3>Violations</h3>
<p class=dim>One row per rule that is not followed, the rules not in doubt first. Open a row for why the guide asks for it and every tool that departs from it.</p>
${[...Map.groupBy(c.violations, (f) => f.rule).values()].sort((a, b) => REQUIREMENTS.indexOf(a[0]!.requirement!) - REQUIREMENTS.indexOf(b[0]!.requirement!) || Number(Boolean(QUESTIONABLE[a[0]!.rule])) - Number(Boolean(QUESTIONABLE[b[0]!.rule])) || new Set(b.map((f) => f.tool)).size - new Set(a.map((f) => f.tool)).size).map((g) => ruleCard(g[0]!.rule, g)).join("") || "<p class=dim>None.</p>"}`);
  }
  sheet("stages", "Each stage in numbers", `<p>What every stage measured on ${esc(date)}. Lint has no numbers of its own: its findings are under <a href="#static">The listing</a>.</p>${detail.join("")}`);

  // ---- policy
  const decisions = tools.map((t) => p.decide(t));
  sheet("policy", "Policy in force", `
<p>The policy in <code>${esc(rel(target.dir))}/policy.md</code> decides what the examiner may do to this server. Every call passes its gate; a tool the gate refuses is never called.</p>
${table(["Setting", "Value"], [
    ["Tools that may be called", `${code(p.callMode)}; ${decisions.filter(([a]) => a).length} of ${decisions.length} listed tools pass the gate`],
    ["Allow and deny patterns", `${p.allow.length} allow, ${p.deny.length} deny`],
    ["Data classification", code(p.classification)],
    ["Results stored as", `${code(p.storeResults)}${p.redactTools.length ? `, ${p.redactTools.length} redaction pattern(s)` : ""}`],
    ["What may be sent to a model", code(p.llmMode)],
  ])}
${decisions.length ? table(["Gate decision", "Tools"], tally(decisions, ([ok, why]) => `${ok ? "Called" : "Not called"}: ${why.replace(/\s*\(.*?\)/, "")}`).map(([why, v]) => [esc(why), v]), "num") : ""}`);

  // ---- tools
  if (c.snap) {
    const perTool = Map.groupBy(c.findings.filter((f) => f.tool), (f) => f.tool!);
    const styleByTool = Map.groupBy(c.violations.filter((f) => f.tool), (f) => f.tool!);
    const wrong = Map.groupBy(c.negative, (x) => x.tool as string);
    const rows = tools.map((t, i) => {
      const fl = perTool.get(t.name) ?? [];
      const [ok, why] = p.decide(t);
      const rec = sv.best.get(t.name);
      const neg = wrong.get(t.name) ?? [];
      const accepted = neg.filter((x) => String(x.outcome).startsWith("accepted")).length;
      const rules = [...Map.groupBy(fl, (f) => `${f.severity}\t${f.rule}`).values()].sort((a, b) => order[a[0]!.severity] - order[b[0]!.severity]);
      const list = fl.length ? `<details><summary>${sevCounts(fl)}</summary><ul>${rules.map((g) => `<li>${sevMark(g[0]!.severity, "")}<a href="#r-${esc(g[0]!.rule)}-${g[0]!.severity}">${md(title(g[0]!.rule))}</a></li>`).join("")}</ul></details>` : "<span class=dim>none</span>";
      const vl = [...Map.groupBy(styleByTool.get(t.name) ?? [], (f) => f.rule).values()].sort((a, b) => REQUIREMENTS.indexOf(a[0]!.requirement!) - REQUIREMENTS.indexOf(b[0]!.requirement!));
      const styled = vl.length ? `<details><summary>${plural(vl.length, "style rule")} not followed</summary><ul>${vl.map((g) => `<li>${reqMark(g[0]!.requirement!)}<a href="#r-${esc(g[0]!.rule)}-style">${md(title(g[0]!.rule))}</a>${doubtMark(g[0]!.rule)}</li>`).join("")}</ul></details>` : "";
      return `<tr id="t-${i}" data-text="${esc(`${t.name} ${[...fl, ...vl.flat()].map((f) => f.rule).join(" ")}`.toLowerCase())}"><td>${code(t.name)}</td><td>${ok ? "called" : "not called"}<div class=why>${esc(why.replace(` (${t.name})`, ""))}</div></td><td>${rec ? esc(SMOKE_STATUS[rec.status] ?? rec.status) : "<span class=dim>–</span>"}</td><td>${neg.length ? `${accepted} of ${neg.length}` : "<span class=dim>–</span>"}</td><td>${list}${styled}</td></tr>`;
    });
    sheet("tools", "Every tool", `<p>One row per listed tool: what the policy gate decides, what the smoke test saw, how many wrong calls were accepted, and its findings. The filter above the findings narrows this table too.</p>
<div class=scroll><table class=tools><thead><tr><th>Tool</th><th>Policy gate</th><th>Smoke test</th><th>Wrong calls accepted</th><th>Findings, style</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`);
  }

  const css = `
:root{color-scheme:light dark;--page:#f9f9f9;--surface:#fff;--fg:#191919;--dim:#666;--line:#e7e7e7;--axis:#c2c2c2;--wash:#f4f4f2;--link:#1b64be;--good:#0aac23;--warn:#fbb315;--crit:#dc3c3d;--idle:#c2c2c2;--onidle:#0b0b0b}
@media(prefers-color-scheme:dark){:root{--page:#0b0b0b;--surface:#191919;--fg:#efefef;--dim:#9c9c9c;--line:#303030;--axis:#474747;--wash:#232323;--link:#6aabf1;--idle:#474747;--onidle:#fff}}
*{box-sizing:border-box}html{scroll-padding-top:3.2rem}
body{font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);background:var(--page);margin:0}
main{max-width:1120px;margin:0 auto;padding:0 1rem 3rem}
header.page{max-width:1120px;margin:0 auto;padding:1.6rem 1rem .4rem}
header.page p.judges{margin:.5rem 0 0;padding:.45rem .7rem;border-left:3px solid var(--link);background:var(--wash);border-radius:0 4px 4px 0}
h1{font-size:1.7rem;margin:0 0 .2rem}h2{font-size:1.25rem;margin:0 0 .8rem}h3{font-size:1.02rem;margin:1.6rem 0 .3rem}h4{font-size:.82rem;margin:1rem 0 .3rem;color:var(--dim);font-weight:600;text-transform:uppercase;letter-spacing:.04em}
a{color:var(--link)}p{margin:.4rem 0 .8rem}.dim{color:var(--dim)}.lead{font-size:1.05rem}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;background:var(--wash);padding:.05rem .3rem;border-radius:3px}
nav{position:sticky;top:0;z-index:2;background:var(--page);border-bottom:1px solid var(--line)}nav div{max-width:1120px;margin:0 auto;padding:.55rem 1rem;display:flex;flex-wrap:wrap;gap:.2rem 1.1rem;font-size:.9rem}
nav a{text-decoration:none}nav a:hover{text-decoration:underline}
.sheet{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:1.2rem 1.4rem;margin-top:1.1rem}
.scroll{overflow-x:auto}table{border-collapse:collapse;margin:.5rem 0 1rem;width:100%}th,td{text-align:left;padding:.35rem .7rem .35rem 0;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--dim);font-size:.82rem;white-space:nowrap}table.num,table.matrix{width:auto;min-width:min(100%,30rem)}table.num td,table.num th{padding-right:2rem}
table.num td:not(:first-child),table.num th:not(:first-child),table.matrix td:not(:first-child),table.matrix th:not(:first-child){text-align:right;font-variant-numeric:tabular-nums}
table.matrix th{white-space:normal;vertical-align:bottom;max-width:7.5rem}table.matrix td:first-child{min-width:15rem}
table.stages td:nth-child(3){color:var(--dim);font-size:.9rem;max-width:30rem}table.stages td:nth-child(2),table.stages td:nth-child(5){white-space:nowrap}
.grade{display:flex;gap:1.1rem;align-items:flex-start;margin:1rem 0 .2rem;padding:.9rem 1rem;background:var(--wash);border-radius:6px;border-left:4px solid var(--c)}
.grade .letter{flex:none;width:4.6rem;height:4.6rem;border-radius:50%;border:5px solid var(--c);display:flex;align-items:center;justify-content:center;font-size:2.5rem;font-weight:700;line-height:1}
.grade .gtx{flex:1;min-width:0}.grade p{margin:.1rem 0 .5rem}.grade table{margin:0}
@media(max-width:640px){.grade{flex-direction:column}}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));gap:.7rem;margin:1rem 0 .4rem}
.tile{background:var(--wash);border-radius:6px;padding:.75rem .95rem;display:flex;gap:.8rem;align-items:center;justify-content:space-between;border-left:4px solid transparent;print-color-adjust:exact;-webkit-print-color-adjust:exact}.tile .tx{flex:1;min-width:0}.tile .k{font-size:.84rem;color:var(--dim)}.tile .k .sev{color:var(--dim)}.tile .v{font-size:2rem;font-weight:600;line-height:1.25}.tile .s{font-size:.84rem;color:var(--dim)}
a.tile{color:inherit;text-decoration:none}a.tile:hover,a.tile:focus-visible{outline:2px solid var(--link);outline-offset:1px}.tile .k a{color:inherit}
.tile.error{border-left-color:var(--crit)}.tile.warning{border-left-color:var(--warn)}.tile.note{border-left-color:var(--axis)}
.meter{height:6px;border-radius:3px;background:var(--line);margin:.25rem 0 .4rem;overflow:hidden}.meter i{display:block;height:100%;border-radius:3px;background:var(--axis)}.meter i.error{background:var(--crit)}.meter i.warning{background:var(--warn)}
.ring{flex:none;width:3.6rem;height:3.6rem;border-radius:50%;background:conic-gradient(var(--c) calc(var(--p)*1%),var(--line) 0);display:grid;place-items:center}.ring span{width:2.7rem;height:2.7rem;border-radius:50%;background:var(--wash);display:grid;place-items:center;font-size:.8rem;font-weight:600}
.pips{display:flex;gap:2px;margin:.25rem 0 .4rem}.pips a{flex:1;height:10px;border-radius:3px;background:var(--line)}.pips a:hover{outline:2px solid var(--fg);outline-offset:1px}.pips a.done{background:var(--good)}.pips a.partly{background:var(--warn)}
table.overlap td:nth-child(2){white-space:nowrap}table.overlap th:first-child{width:27%}table.overlap th:nth-child(3){width:27%}
table.stages th:nth-child(3),table.stages td:nth-child(3){width:36%;min-width:19rem}table.stages td:nth-child(4){min-width:14rem}table.stages td:nth-child(1),table.stages td:nth-child(2){white-space:nowrap}
code.stagecmd{display:block;width:fit-content;margin-top:.3rem;font-size:.8rem;color:var(--fg)}
.pv{margin:.15rem 0}.clash{font-size:.85rem;border-left:3px solid var(--warn);padding-left:.5rem;margin-bottom:.2rem}.pv b{font-weight:600}
.doubt{display:inline-block;font-size:.72rem;font-style:italic;font-weight:400;line-height:1.5;color:var(--dim);border:1px dashed var(--axis);border-radius:3px;padding:0 .35rem;margin-left:.45rem;white-space:nowrap}.reqs .doubt{margin:0 .5rem 0 -.15rem}td .req+.doubt{margin-left:-.1rem}
.doubtnote{border-left:3px dashed var(--axis);background:var(--wash);padding:.45rem .8rem;margin:.1rem 0 .9rem}table.doubts td:nth-child(3){min-width:22rem}table.doubts td:first-child,table.doubts td:last-child{white-space:nowrap}#style td:nth-child(2){white-space:nowrap}
.req{display:inline-block;font-size:.7rem;font-weight:700;letter-spacing:.05em;line-height:1.5;padding:0 .4rem;border-radius:3px;border:1.5px solid var(--fg);margin-right:.5rem;white-space:nowrap;justify-self:start}.req.must{background:var(--fg);color:var(--surface)}.req.may{border-color:var(--axis);color:var(--dim)}.reqs{margin-right:.9rem;white-space:nowrap}
.sev{white-space:nowrap;margin-right:.7rem}.sev::before{content:"";display:inline-block;width:.72em;height:.72em;margin-right:.4em;vertical-align:-.02em}
.sev.error::before{background:var(--crit);border-radius:2px}.sev.warning::before{background:var(--warn);clip-path:polygon(50% 0,100% 100%,0 100%)}.sev.note::before{background:var(--axis);border-radius:50%;transform:scale(.8)}
.st{white-space:nowrap}.st::before{content:"";display:inline-block;width:.68em;height:.68em;border-radius:50%;margin-right:.45em;border:1.5px solid var(--axis)}
.st.done::before{background:var(--good);border-color:var(--good)}.st.partly::before{background:linear-gradient(90deg,var(--warn) 50%,transparent 50%);border-color:var(--warn)}.st.none{color:var(--dim)}
h3 .st{font-weight:400;font-size:.88rem;margin-left:.5rem}.levelcount{font-weight:400;font-size:.9rem;margin-left:.6rem}
ol.steps{padding-left:1.5rem;margin:.3rem 0 1rem}ol.steps li{margin:.2rem 0 1rem;padding-left:.2rem}ol.steps li p{margin:.15rem 0 .4rem}
pre.cmd{background:var(--wash);border-radius:6px;padding:.55rem .8rem;margin:.3rem 0;overflow-x:auto;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
.legend{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:.3rem 1.2rem;margin:.6rem 0 1rem;font-size:.92rem}.legend div{display:flex;gap:.2rem}.legend .sev{font-weight:600}.legend span+span{color:var(--dim)}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem 1rem;padding:.6rem .8rem;background:var(--wash);border-radius:6px;font-size:.9rem}
.toolbar[hidden]{display:none}.toolbar input[type=search]{font:inherit;padding:.3rem .5rem;min-width:15rem;border:1px solid var(--axis);border-radius:4px;background:var(--surface);color:var(--fg)}
.toolbar button{font:inherit;padding:.25rem .6rem;border:1px solid var(--axis);border-radius:4px;background:var(--surface);color:var(--fg);cursor:pointer}
details.rule{border:1px solid var(--line);border-radius:6px;margin:.4rem 0}details.rule[open]{border-color:var(--axis)}
details.rule>summary{display:grid;grid-template-columns:6.2rem 1fr auto auto;gap:.2rem .9rem;align-items:baseline;padding:.5rem .8rem;cursor:pointer;list-style:none}
details.rule>summary::-webkit-details-marker{display:none}details.rule>summary:hover{background:var(--wash)}
.rt{font-weight:600}.cnt{color:var(--dim);font-size:.9rem;white-space:nowrap}details.rule>summary code{color:var(--dim);background:none;padding:0}
.body{padding:.2rem .9rem .7rem;border-top:1px solid var(--line)}
dl.exp{display:grid;grid-template-columns:11rem 1fr;gap:.3rem 1rem;margin:.7rem 0}dl.exp dt{color:var(--dim);font-size:.9rem}dl.exp dd{margin:0}
.found{font-style:italic}.common{line-height:1.9}details.rule td:first-child,table.tools td:first-child,#style td:first-child{white-space:nowrap}details.rule td:first-child code,table.tools td:first-child code,#style td:first-child code{overflow-wrap:normal}.chips{line-height:2}.chips a{text-decoration:none;margin-right:.2rem}.quote{color:var(--dim)}
details.more{margin:.3rem 0 1rem}details.more>summary,td details>summary{cursor:pointer;color:var(--link)}td details>summary .sev{color:var(--fg)}
td ul{margin:.3rem 0;padding-left:0;list-style:none}td li .sev{margin-right:0}.why{color:var(--dim);font-size:.82rem}
.stage{border-top:1px solid var(--line);margin-top:1.2rem}.stage:first-of-type{border-top:0;margin-top:0}
figure.seg{margin:.8rem 0 1rem}.track{display:flex;gap:2px;height:28px}.track span{min-width:3px;border-radius:4px;color:#fff;font-size:.82rem;font-weight:600;line-height:28px;padding-left:.45rem;overflow:hidden;white-space:nowrap}
.track .good,figcaption i.good{background:var(--good)}.track .warn,figcaption i.warn{background:var(--warn)}.track .crit,figcaption i.crit{background:var(--crit)}.track .idle,figcaption i.idle{background:var(--idle)}
.track .warn{color:#0b0b0b}.track .idle{color:var(--onidle)}
figcaption{display:flex;flex-wrap:wrap;gap:.2rem 1.2rem;margin-top:.45rem;font-size:.88rem;color:var(--dim)}figcaption i{display:inline-block;width:.7rem;height:.7rem;border-radius:2px;margin-right:.35rem}figcaption b{color:var(--fg);font-weight:600}
footer{max-width:1120px;margin:0 auto;padding:0 1rem 2.5rem;color:var(--dim);font-size:.88rem}
@media(max-width:700px){details.rule>summary{grid-template-columns:1fr auto}dl.exp{grid-template-columns:1fr}.rt{grid-column:1/-1}}
@media print{nav,.toolbar{display:none}body{background:#fff}.sheet{border:0;padding:0}}`;
  const js = `
(()=>{const bar=document.getElementById('bar');if(!bar)return;bar.hidden=false;
const q=document.getElementById('q'),boxes=[...bar.querySelectorAll('input[type=checkbox]')],shown=document.getElementById('shown');
const rules=[...document.querySelectorAll('details.rule')],rows=[...document.querySelectorAll('table.tools tbody tr')];
function apply(){const t=q.value.trim().toLowerCase(),on=new Set(boxes.filter(b=>b.checked).map(b=>b.value));let k=0;
for(const r of rules){const hide=(r.dataset.sev!=='style'&&!on.has(r.dataset.sev))||(t!==''&&!r.dataset.text.includes(t));r.hidden=hide;if(!hide)k++}
for(const r of rows)r.hidden=t!==''&&!r.dataset.text.includes(t);
shown.textContent=k+' of '+rules.length+' rules shown'}
function jump(){const el=document.getElementById(decodeURIComponent(location.hash.slice(1)));if(el&&el.tagName==='DETAILS'){el.hidden=false;el.open=true;el.scrollIntoView()}}
q.addEventListener('input',apply);boxes.forEach(b=>b.addEventListener('change',apply));addEventListener('hashchange',jump);
document.getElementById('open').onclick=()=>rules.forEach(r=>{if(!r.hidden)r.open=true});
document.getElementById('shut').onclick=()=>rules.forEach(r=>{r.open=false});
document.querySelectorAll('a.tile[data-only]').forEach(a=>a.addEventListener('click',()=>{boxes.forEach(b=>{b.checked=b.value===a.dataset.only});q.value='';apply()}));apply();jump()})();`;
  const file = reportFile(target, endpoint, date);
  const html = `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>${esc(p.name)} ${esc(endpoint)} ${esc(date)}</title>
<style>${css}
</style>
<nav><div><a href="#top">Summary</a><a href="#next">What to do next</a><a href="#findings">Findings</a>${c.snap ? '<a href="#overlap">Tool overlap</a>' : ""}${c.style ? '<a href="#style">Style guide</a>' : ""}<a href="#stages">Each stage</a><a href="#policy">Policy</a>${c.snap ? '<a href="#tools">Every tool</a>' : ""}</div></nav>
<header class=page><h1>${esc(p.name)}</h1><p class=dim><a href="${esc(HOME)}">mcp-examiner</a> report · target ${code(target.id)} · endpoint ${code(endpoint)} · ${esc(date)}</p>
<p class=judges>${judges(c).length ? `<b>Model:</b> ${judges(c).map(esc).join(" · ")}` : "<b>Model:</b> none"}</p></header>
<main>
${sheets.join("\n")}
</main>
<footer><p>Built ${esc(now())} by <a href="${esc(HOME)}">mcp-examiner</a> from <code>${esc(rel(target.dataDir(date, [], false)))}/</code> and the snapshot${c.snap ? ` of ${esc(c.snap.captured)}` : ""}. Every number is recomputed from those records on each build. No result content is printed here: counts, shapes, text of the listing quoted as evidence, and scrubbed messages only.</p>
<p>Build it again: <code>./mcp-examiner report ${esc(target.id)}${endpoint !== Object.keys(p.endpoints)[0] ? ` --endpoint ${esc(endpoint)}` : ""}${date !== TODAY ? ` --date ${esc(date)}` : ""}</code>. Each build is a new file; this one is <code>${esc(path.basename(file))}</code>.</p></footer>
<script>${js}
</script>
</html>
`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, html);
  writeJson(path.join(target.dataDir(date, []), `findings.${endpoint}.json`), [...c.findings, ...c.violations]);
  return { file, data: c, steps: todo, unexplained: [...unexplained].sort() };
}

const rel = (file: string): string => (path.relative(ROOT, file).startsWith("..") ? file : path.relative(ROOT, file));

/**
 * A new file for each build, named by the local time it was built, so an earlier report is never
 * overwritten: <endpoint>.<stamp>.html, with .data-<date> added when the data is of another day.
 */
export function reportFile(target: Target, endpoint: string, date: string): string {
  return path.join(target.reportsDir(), `${endpoint}.${stamp()}${date === TODAY ? "" : `.data-${date}`}.html`);
}

/** The steps as plain text, for the command line. */
export function stepsText(list: Step[]): string {
  return list.map((s, i) => `${String(i + 1).padStart(3)}. ${s.title}${s.commands.map((x) => `\n       ${x}`).join("")}`).join("\n");
}
