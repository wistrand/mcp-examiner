/**
 * Command line: node src/cli.ts <command> <target> [options], or ./mcp-examiner <command> <target>.
 * Run with no arguments for the list of commands.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import * as auth from "./auth.ts";
import { PolicyDenied, Session, TransportError, classify, describe, payloadOf, resultOf } from "./client.ts";
import * as conformance from "./conformance.ts";
import * as evals from "./evals.ts";
import * as harness from "./harness.ts";
import * as lint from "./lint.ts";
import { LlmError } from "./llm.ts";
import * as monitor from "./monitor.ts";
import * as negative from "./negative.ts";
import * as pack from "./pack.ts";
import * as pagination from "./pagination.ts";
import { now, redact, redactResult, shape, writeJson } from "./records.ts";
import type { Finding } from "./records.ts";
import * as report from "./report.ts";
import * as review from "./review.ts";
import * as smoke from "./smoke.ts";
import * as snapshot from "./snapshot.ts";
import { ROOT, TARGETS, TARGETS_LOCAL, TODAY, Target, TargetError, allTargetIds, safeName } from "./target.ts";
import type { Json } from "./target.ts";

const USAGE = `mcp-examiner: analysis of MCP servers

  ./mcp-examiner <command> <target> [options]

Targets
  targets                       list the targets
  new <id>                      start targets/<id>/ from the template; --local starts it in targets-local/,
                                which git ignores
  policy <target>               the policy in force and the gate decision for every listed tool
  auth <target> login|status|refresh|logout     [--device] [--port N] [--no-browser] [--new-client]
                                --endpoint NAME for an endpoint with its own login

Static (nothing called but list methods)
  snapshot <target>             capture the listing now, under a new time-stamped name
  diff <target>                 the two newest snapshots, or --from DATE --to DATE
                                or two endpoints of the target: --endpoint A --against B
  lint <target>                 static rules on the newest snapshot
  style <target>                the target's own style.md, checked against the listing and the smoke records

Protocol
  conformance <target>          protocol methods, capabilities, authorization discovery

Dynamic (tools called through the policy gate)
  smoke <target>                one valid call per allowed tool, result checked against outputSchema   [--only S] [--retry] [--force]
  negative <target>             one mistake at a time on each call that answered                        [--only S] [--max N]
  pagination <target>           page size, continuation, oversize requests                              [--only S]
  monitor <target>              poll tools/list and record changes                                      [--interval S] [--hours H] [--polls N]
  call <target> <tool>          one gated call, for exploration                                         [--args JSON]

Model-assisted (the policy's llm.mode must allow it; --model, MCPE_MODEL or the policy's llm.model)
  review <target>               a model judges the listing against a rubric    [--worksheet] [--estimate]
                                --pairs: only compare the pairs of tools that read alike, and add that to the judgements
  eval <target>                 a model solves the target's tasks with its tools [--runs N] [--judge-model M] [--no-skills] [--estimate]
                                --tools search (default): the model finds tools by a search; --tools all: every definition up front
                                --param name=value adds a field to the model request (review and eval), as the policy's llm.params does

Model-assisted through an agent harness (no model key here; the policy's llm.harnesses must name the harness)
  review <target> --harness NAME                starts the harness (claude, codex) to judge the listing; --worksheet only writes the worksheet
  eval <target> --harness NAME  starts the harness once per task, in an empty directory   [--runs N] [--only S] [--no-skills] [--model M]
                                --model is the harness's model; claude runs on sonnet when none is given
                                --plan starts nothing and prints what to start another harness with
  serve <target> --task ID --harness NAME       the MCP server a harness run is given: gated tools, one run recorded  [--run N] [--model LABEL]

Reporting
  findings <target>             every finding of the date as JSON lines        [--level L] [--severity S]
                                --style prints the style violations instead
  report <target>               build a report; each build is a new time-stamped file
  pack <target>                 one zip of the target, its newest records, snapshots and report; unpacked at the root
                                of a clone it can be viewed, built again or run again. --date picks another day's records
  run <target>                  snapshot, conformance, lint, smoke, negative, pagination, style, report  [--steps a,b] [--with-llm] [--list]

Common options: --endpoint NAME (default: the first in the policy)   --date YYYY-MM-DD (default: today)

Output goes to out/<target>/ with snapshots/, data/ and reports/ in it. --out DIR or MCPE_OUT names
another root; the policy's output block moves or renames the parts for one target.
`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    endpoint: { type: "string" }, date: { type: "string" }, out: { type: "string" }, only: { type: "string" }, retry: { type: "boolean" }, force: { type: "boolean" },
    max: { type: "string" }, interval: { type: "string" }, hours: { type: "string" }, polls: { type: "string" }, args: { type: "string" },
    model: { type: "string" }, "judge-model": { type: "string" }, runs: { type: "string" }, "no-skills": { type: "boolean" }, tools: { type: "string" }, param: { type: "string", multiple: true },
    harness: { type: "string" }, task: { type: "string" }, run: { type: "string" }, plan: { type: "boolean" },
    local: { type: "boolean" }, worksheet: { type: "boolean" }, pairs: { type: "boolean" }, estimate: { type: "boolean" }, steps: { type: "string" }, "with-llm": { type: "boolean" }, list: { type: "boolean" },
    from: { type: "string" }, to: { type: "string" }, against: { type: "string" }, level: { type: "string" }, severity: { type: "string" }, style: { type: "boolean" },
    device: { type: "boolean" }, port: { type: "string" }, "no-browser": { type: "boolean" }, "new-client": { type: "boolean" }, help: { type: "boolean", short: "h" },
  },
});

const [command, targetId, extra] = positionals;
const date = opt.date ?? TODAY;
if (opt.out) process.env.MCPE_OUT = opt.out;
if (opt.param?.length) {
  // --param name=value adds a field to the model request body for this run; the value is JSON when it parses as JSON.
  process.env.MCPE_LLM_PARAMS = JSON.stringify(Object.fromEntries(opt.param.map((p) => {
    const at = p.indexOf("=");
    if (at < 1) {
      console.error(`--param is name=value; got ${p}`);
      process.exit(2);
    }
    let value: unknown = p.slice(at + 1);
    try { value = JSON.parse(String(value)); } catch {}
    return [p.slice(0, at), value];
  })));
}
const rel = (file: string) => (path.relative(ROOT, file).startsWith("..") ? file : path.relative(ROOT, file));

function summarize(findings: Finding[]): string {
  const n = (s: string) => {
    const k = findings.filter((f) => f.severity === s).length;
    return `${k} ${s}${k === 1 ? "" : "s"}`;
  };
  return `${findings.length} finding${findings.length === 1 ? "" : "s"}: ${n("error")}, ${n("warning")}, ${n("note")}`;
}

/** Style violations are counted by the level of their rule, apart from findings. */
function summarizeStyle(violations: Finding[], doubted: Set<string> = new Set()): string {
  const k = (r: string) => violations.filter((f) => f.requirement === r).length;
  const q = violations.filter((f) => doubted.has(f.rule)).length;
  return `${violations.length} style violation${violations.length === 1 ? "" : "s"}: ${k("must")} MUST, ${k("should")} SHOULD, ${k("may")} MAY${q ? `; ${q} on rules marked questionable (?)` : ""}`;
}

/** The finding rule ids of the rules a collected style guide marks as questionable. */
const doubtedRules = (c: report.Collected): Set<string> => new Set((c.style?.rules ?? []).filter((r) => r.questionable).map((r) => `style-${r.id}`));

function printFindings(findings: Finding[], doubted: Set<string> = new Set()): void {
  const byRule = Map.groupBy(findings, (f) => f.rule);
  const label = (f: Finding) => f.requirement?.toUpperCase() ?? f.severity;
  const shown = (f: Finding) => `${label(f)}${doubted.has(f.rule) ? " ?" : ""}`;
  const rank = (f: Finding) => ["error", "warning", "note", "MUST", "SHOULD", "MAY"].indexOf(label(f));
  if (findings.length && findings.every((f) => f.requirement)) {
    for (const [rule, list] of [...byRule].sort((a, b) => rank(a[1][0]!) - rank(b[1][0]!) || Number(doubted.has(a[0])) - Number(doubted.has(b[0])) || b[1].length - a[1].length)) {
      const tools = [...new Set(list.map((f) => f.tool).filter(Boolean))];
      console.log(`${shown(list[0]!).padEnd(8)} ${rule.padEnd(40)} ${String(list.length).padStart(3)}  ${tools.slice(0, 3).join(", ")}${tools.length > 3 ? ` +${tools.length - 3}` : ""}`);
    }
    return console.log(summarizeStyle(findings, doubted));
  }
  // A rule can raise two severities; each gets its own line, so a warning is not printed under "error".
  const bySeverity = Map.groupBy(findings, (f) => `${f.rule}\t${f.severity}`);
  for (const [key, list] of [...bySeverity].sort((a, b) => a[1][0]!.severity.localeCompare(b[1][0]!.severity) || b[1].length - a[1].length)) {
    const rule = key.split("\t")[0]!;
    const tools = [...new Set(list.map((f) => f.tool).filter(Boolean))];
    console.log(`${list[0]!.severity.padEnd(8)} ${rule.padEnd(40)} ${String(list.length).padStart(3)}  ${tools.slice(0, 3).join(", ")}${tools.length > 3 ? ` +${tools.length - 3}` : ""}`);
  }
  console.log(summarize(findings));
}

function needSnapshot(target: Target, endpoint: string): snapshot.Snapshot {
  const snap = snapshot.load(target, endpoint);
  if (!snap) throw new TargetError(`no snapshot of ${target.id}/${endpoint}; run: ./mcp-examiner snapshot ${target.id}`);
  return snap;
}

type Step = { name: string; llm?: boolean; run: (t: Target, endpoint: string) => Promise<void> };

/** --tools for eval: how the tools are offered to the model. */
function toolMode(): evals.ToolMode {
  const v = opt.tools ?? "search";
  if (!(evals.TOOL_MODES as readonly string[]).includes(v)) throw new TargetError(`--tools is one of ${evals.TOOL_MODES.join(", ")}`);
  return v as evals.ToolMode;
}

const STEPS: Step[] = [
  {
    name: "snapshot", run: async (t, endpoint) => {
      const { file, snap, created } = await snapshot.capture(t, endpoint, date);
      console.log(`${snap.tools.length} tools ${created ? "->" : "as captured in"} ${rel(file)}`);
    },
  },
  {
    name: "conformance", run: async (t, endpoint) => {
      const out = await conformance.run(t, endpoint);
      writeJson(path.join(t.dataDir(date, ["conformance"]), `${endpoint}.json`), { checked_at: now(), ...out });
      printFindings(out.findings);
    },
  },
  { name: "lint", run: async (t, endpoint) => printFindings(lint.run(needSnapshot(t, endpoint))) },
  { name: "smoke", run: async (t, endpoint) => printFindings(smoke.findings(await smoke.run(t, { endpoint, date, only: opt.only, retry: opt.retry, force: opt.force }))) },
  {
    name: "negative", run: async (t, endpoint) => {
      const { cases, skipped } = await negative.run(t, { endpoint, date, only: opt.only, limit: opt.max ? Number(opt.max) : undefined });
      console.log(`${cases.length} cases, ${skipped.length} tools left out`);
      printFindings(negative.findings(cases, needSnapshot(t, endpoint).tools));
    },
  },
  { name: "pagination", run: async (t, endpoint) => printFindings(pagination.findings(await pagination.run(t, { endpoint, date, only: opt.only }))) },
  {
    name: "style", run: async (t, endpoint) => {
      const c = report.collect(t, endpoint, date);
      if (!c.style) return console.log(`no style guide: ${t.id} has no style.md`);
      if (c.violations.length) printFindings(c.violations, doubtedRules(c));
      else console.log(summarizeStyle([]));
      const rows = c.coverage;
      const n = (s: string) => rows.filter((r) => r.state === s).length;
      console.log(`${c.style.name}: ${rows.length} rules, ${n("checked")} checked, ${n("needs a reader")} need a reader, ${n("not run")} wait for a stage, ${n("not checked")} not checked`);
    },
  },
  {
    name: "review", llm: true, run: async (t, endpoint) => {
      const snap = needSnapshot(t, endpoint);
      if (opt.harness) harness.permit(t.policy, opt.harness, "metadata");
      if (opt.worksheet) return console.log(`worksheet -> ${rel(review.worksheet(t, snap, date))}\nWrite judgements.json next to it, then build the report.`);
      if (opt.estimate) return console.log(JSON.stringify(review.estimate(t, snap), null, 2));
      // With a harness, each batch is a fresh run of it with no tools; the batches and the checks on the answers are the same.
      const asker = opt.harness ? harness.asModel(t, opt.harness, harness.startModel(opt.harness, opt.model)) : undefined;
      const file = await review.run(t, snap, date, { model: opt.model, pairsOnly: opt.pairs, asker, reviewer: asker?.reviewer });
      console.log(`judgements -> ${rel(file)}`);
      const odd = review.unknownSeverities(review.load(t, endpoint, date));
      if (Object.keys(odd).length) console.log(`The reviewer used severities the rubric does not define (${Object.entries(odd).map(([k, n]) => `${k}: ${n}`).join(", ")}). They are read as notes.`);
      printFindings(review.findings(t, snap, review.load(t, endpoint, date)));
    },
  },
  {
    name: "eval", llm: true, run: async (t, endpoint) => {
      if (opt.harness) {
        const o = { harness: opt.harness, endpoint, only: opt.only, launcher: path.join(ROOT, "mcp-examiner"), withSkills: !opt["no-skills"], tools: needSnapshot(t, endpoint).tools, runs: Number(opt.runs ?? 1), model: opt.model };
        // --plan starts nothing: it prints what to start a harness with, one line per run. For a harness this cannot start itself.
        if (opt.plan) return harness.plan(t, o).forEach((p) => console.log(JSON.stringify(p)));
        return console.log(JSON.stringify(evals.summary(await harness.runEval(t, o)), null, 2));
      }
      if (opt.estimate) return console.log(JSON.stringify(evals.estimate(t, needSnapshot(t, endpoint).tools, Number(opt.runs ?? 1)), null, 2));
      const runs = await evals.run(t, { endpoint, model: opt.model, judgeModel: opt["judge-model"], runs: Number(opt.runs ?? 1), only: opt.only, withSkills: !opt["no-skills"], tools: toolMode() });
      console.log(JSON.stringify(evals.summary(runs), null, 2));
    },
  },
  {
    name: "report", run: async (t, endpoint) => {
      const out = report.build(t, endpoint, date);
      console.log(`${report.gradeText(report.grade(out.data))}; ${summarize(out.data.findings)}${out.data.style ? `; ${summarizeStyle(out.data.violations, doubtedRules(out.data))}` : ""} -> ${rel(out.file)}`);
      if (out.unexplained.length) console.log(`no explanation in src/rules.ts for: ${out.unexplained.join(", ")}`);
      console.log(`\nWhat to do next (the report says why):\n${report.stepsText(out.steps)}`);
    },
  },
];

async function pipeline(t: Target, endpoint: string): Promise<number> {
  const wanted = opt.steps ? opt.steps.split(",") : STEPS.filter((s) => !s.llm || opt["with-llm"]).map((s) => s.name);
  const unknown = wanted.filter((w) => !STEPS.some((s) => s.name === w));
  if (unknown.length) throw new TargetError(`unknown step(s): ${unknown.join(", ")}; steps are ${STEPS.map((s) => s.name).join(", ")}`);
  if (opt.list) {
    for (const s of STEPS) console.log(`${wanted.includes(s.name) ? "run " : "skip"}  ${s.name}${s.llm ? "  (model-assisted)" : ""}`);
    return 0;
  }
  let failed = 0;
  for (const s of STEPS.filter((x) => wanted.includes(x.name))) {
    console.log(`\n== ${s.name}`);
    try {
      await s.run(t, endpoint);
    } catch (e) {
      if (!isExpected(e)) throw e;
      failed++;
      console.log(`${s.name} failed: ${(e as Error).message}`); // a step that fails does not stop the later ones
    }
  }
  return failed ? 1 : 0;
}

function isExpected(e: unknown): boolean {
  return e instanceof TargetError || e instanceof auth.AuthError || e instanceof TransportError || e instanceof PolicyDenied || e instanceof LlmError;
}

async function main(): Promise<number> {
  if (!command || opt.help) {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  if (command === "targets") {
    for (const id of allTargetIds()) {
      const t = new Target(id);
      console.log(`${id.padEnd(24)} ${Object.keys(t.policy.endpoints).join(",").padEnd(16)} calls: ${t.policy.callMode.padEnd(10)} llm: ${t.policy.llmMode.padEnd(9)} skills: ${t.skills.length}`);
    }
    return 0;
  }
  if (!targetId) throw new TargetError(`${command} needs a target; targets: ${allTargetIds().join(", ") || "(none)"}`);
  if (command === "new") {
    const dest = path.join(opt.local ? TARGETS_LOCAL : TARGETS, targetId);
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(targetId)) throw new TargetError("a target id is 1 to 48 characters from a-z, 0-9 and -");
    if (allTargetIds().includes(targetId) || fs.existsSync(dest)) throw new TargetError(`target ${targetId} exists`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(TARGETS, "_template"), dest, { recursive: true });
    for (const file of ["policy.md", "README.md"].map((f) => path.join(dest, f))) fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("TARGET_ID", targetId));
    console.log(`Created ${rel(dest)}/. Edit policy.md first: the endpoint, then what may be called. README.md is for whoever runs it next.`);
    return 0;
  }

  const t = new Target(targetId);
  const endpoint = opt.endpoint ?? Object.keys(t.policy.endpoints)[0]!;
  t.policy.endpoint(endpoint);

  switch (command) {
    case "policy": {
      const p = t.policy;
      console.log(`${p.name} (${t.id})\n  calls.mode ${p.callMode}, ${p.allow.length} allow, ${p.deny.length} deny, at most ${p.maxCalls} calls a session\n  data: ${p.classification}, results stored as ${p.storeResults}, ${p.redactTools.length} redaction pattern(s)\n  llm.mode ${p.llmMode}, at most ${p.llmMaxTokens} tokens a run; harnesses: ${p.llmHarnesses.join(", ") || "none"}\n  skills: ${t.skills.map((s) => s.name).join(", ") || "(none)"}; ${t.fixtures().length} fixtures, ${t.tasks().length} tasks`);
      const snap = snapshot.load(t, endpoint);
      if (!snap) console.log(`\nNo snapshot of ${endpoint} yet, so no gate decisions to show.`);
      else {
        console.log(`\nGate decisions on the snapshot of ${snap.captured}:`);
        for (const tool of snap.tools) {
          const [ok, why] = p.decide(tool);
          console.log(`  ${ok ? "call" : "skip"}  ${tool.name.padEnd(44)} ${why}`);
        }
      }
      return 0;
    }
    case "auth": {
      if (extra === "login") await auth.login(t, { device: opt.device, port: opt.port ? Number(opt.port) : undefined, browser: !opt["no-browser"], newClient: opt["new-client"], endpoint });
      else if (extra === "refresh") await auth.refresh(t, endpoint);
      else if (extra === "logout") auth.logout(t, endpoint);
      else return auth.status(t, endpoint);
      return 0;
    }
    case "diff": {
      if (opt.against) {
        t.policy.endpoint(opt.against);
        const a = snapshot.load(t, endpoint, opt.from), b = snapshot.load(t, opt.against, opt.to);
        if (!a || !b) throw new TargetError(`a snapshot of both ${endpoint} and ${opt.against} is needed`);
        const d = snapshot.diff(a, b);
        console.log(`${endpoint} (${a.captured}) -> ${opt.against} (${b.captured})`);
        console.log(JSON.stringify(d, null, 2));
        return 0;
      }
      const have = snapshot.stamps(t, endpoint);
      // --from and --to each take a date or a whole stamp; the newest snapshot that matches is used.
      const to = have.filter((s) => !opt.to || s.startsWith(opt.to)).at(-1);
      const from = have.filter((s) => to && s < to && (!opt.from || s.startsWith(opt.from))).at(-1);
      if (!from || !to) throw new TargetError(`two snapshots are needed; ${t.id}/${endpoint} has ${have.length}${opt.from || opt.to ? `: ${have.join(", ")}` : ""}`);
      const d = snapshot.diff(snapshot.load(t, endpoint, from)!, snapshot.load(t, endpoint, to)!);
      console.log(`${from} -> ${to}`);
      console.log(JSON.stringify(d, null, 2));
      printFindings(snapshot.diffFindings(d));
      return 0;
    }
    case "monitor":
      await monitor.run(t, { endpoint, intervalS: opt.interval ? Number(opt.interval) : undefined, hours: opt.hours ? Number(opt.hours) : undefined, polls: opt.polls ? Number(opt.polls) : undefined });
      printFindings(monitor.findings(t, endpoint, TODAY));
      return 0;
    case "call": {
      if (!extra) throw new TargetError("call needs a tool name");
      let args: Json;
      try {
        args = JSON.parse(opt.args ?? "{}");
      } catch {
        throw new TargetError("--args is not valid JSON");
      }
      const reply = await Session.use(t, endpoint, (s) => s.callTool(extra, args));
      const result = resultOf(reply);
      const { mode, sensitive } = t.policy.storage(extra);
      const rec = { tool: extra, endpoint, called_at: now(), arguments: sensitive ? redact(args) : args, status: classify(reply), seconds: reply.seconds, bytes: reply.bytes,
                    shape: shape(payloadOf(result)), note: result ? null : describe(reply), stored: mode, result: mode === "full" ? result : mode === "redacted" ? redactResult(result) : null };
      const file = path.join(t.dataDir(date, ["explore", endpoint]), `${now().replace(/[:]/g, "")}.${safeName(extra)}.json`);
      writeJson(file, rec);
      console.log(JSON.stringify({ ...rec, result: undefined }, null, 2));
      console.log(`-> ${rel(file)}${mode === "full" ? " (holds the full result)" : ""}`);
      return 0;
    }
    case "serve":
      await harness.serve(t, { endpoint, task: opt.task, harness: opt.harness, run: opt.run ? Number(opt.run) : undefined, model: opt.model, withSkills: !opt["no-skills"] });
      return 0;
    case "findings": {
      const c = report.collect(t, endpoint, date);
      for (const f of opt.style ? c.violations : c.findings) {
        if ((!opt.level || f.level === opt.level) && (!opt.severity || f.severity === opt.severity)) console.log(JSON.stringify(f));
      }
      return 0;
    }
    case "pack": {
      // The newest date with records, unless one is named: a pack is of what was last measured.
      const made = pack.run(t, opt.date ?? pack.dates(t).at(-1) ?? TODAY);
      console.log(`${made.files} files: ${t.id}, its records of ${made.date}, snapshots and ${made.reports ? "report" : "no report"}; ${Math.ceil(made.bytes / 1024)} kB -> ${rel(made.file)}`);
      if (!made.reports) console.log(`No report of ${made.date} exists to pack; \`report ${t.id}${made.date === TODAY ? "" : ` --date ${made.date}`}\` builds one.`);
      if (t.local) console.log("This is a local target: the pack names it and its endpoints. Keep it out of the repository and share it only with who may see the target.");
      if (t.policy.storeResults === "full") console.log("The policy stores results in full, so the pack holds result content.");
      console.log(`To use it, unpack at the root of a clone: unzip ${rel(made.file)} -d <clone>.${t.policy.authMethod === "none" ? "" : ` Login state is not packed: \`auth ${t.id} login\` there before a stage that connects.`}`);
      return 0;
    }
    case "run":
      return pipeline(t, endpoint);
    default: {
      const step = STEPS.find((s) => s.name === command);
      if (!step) throw new TargetError(`unknown command: ${command}\n\n${USAGE}`);
      await step.run(t, endpoint);
      return 0;
    }
  }
}

try {
  process.exitCode = await main();
} catch (e) {
  if (!isExpected(e)) throw e;
  console.error((e as Error).message);
  process.exitCode = 1;
}
