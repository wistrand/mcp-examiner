/**
 * Evals: a model solves tasks with the target's tools, and the runs are graded.
 *
 * Tasks come from the target's skills (skills/<name>/tasks.json). The model is offered only the
 * tools the policy allows, and every call it makes goes through the same gate as every other
 * stage. Tool results are sent to the model, so the policy must set llm.mode to results.
 *
 * How the tools are offered, as clients do it:
 *     search   the default. The model sees every tool's name and the first sentence of its description,
 *              and one function, search_tools, which returns full definitions. A returned tool is loaded:
 *              it can be called from the next turn on. This is how a client handles a large catalogue.
 *     all      every definition is sent with every request, in a fixed order so that an endpoint
 *              with a prompt cache reads the listing from it after the first turn.
 * The search is model-free (terms weighted by rarity, a match in the name counting more), so a miss
 * says something about the listing's words and not about a second model.
 *
 * Graders, per task:
 *     expect_tools   code-based: was the first call, and any call, one of the expected tools
 *     contains       code-based: the answer holds the value (case-insensitive)
 *     regex          code-based: the answer matches the pattern
 *     reference      code-based: the answer holds a value computed now by a gated call and a JSON Pointer
 *     rubric         model-based: a second completion judges the answer against the rubric
 *
 * One line per run in out/<target>/data/<date>/evals/<endpoint>/runs.jsonl: the trajectory as tool
 * names, statuses, sizes and timings, the searches and what they loaded, the grade, the tokens
 * (and how many came from the cache), and the model that served it. The answer text, the search
 * queries and the grader's remark are kept only when the policy stores full results.
 */
import path from "node:path";
import { PolicyDenied, Session, classify, payloadOf, resultOf } from "./client.ts";
import { Llm, LlmError, estimateTokens, parseJson } from "./llm.ts";
import { appendJsonl, finding, now, readJsonl, redact } from "./records.ts";
import type { Finding } from "./records.ts";
import * as js from "./schema.ts";
import { TODAY } from "./target.ts";
import type { Json, Target, Task, Tool } from "./target.ts";

const MAX_TURNS = 12;
export const TOOL_MODES = ["search", "all"] as const;
export type ToolMode = (typeof TOOL_MODES)[number];
const SEARCH = "search_tools";
const SEARCH_MAX = 5;
const SEARCH_DEF = { type: "function", function: { name: SEARCH, description: `Loads tools from the catalogue in the system message. Give a query in plain words, or exact names. Returns the full definition of up to ${SEARCH_MAX} tools; each returned tool can be called from your next turn on.`,
  parameters: { type: "object", properties: { query: { type: "string", description: "What the tool should do, in a few words." }, names: { type: "array", items: { type: "string" }, description: "Exact tool names from the catalogue, to load them without a search." } }, additionalProperties: false } } };
const SEARCH_SYSTEM = `The tools are not loaded yet. TOOL CATALOGUE below lists every tool with the start of its description. To use one, first call ${SEARCH} with a query or with exact names; a tool it returns can be called from your next turn on. Calling a tool that is not loaded fails.`;
const RESULT_CAP = 100_000; // characters of one tool result shown to the model
const SYSTEM = `You answer a question using the tools you are given. Call tools as needed; do not guess what a tool would return.
When you have the answer, reply with a short explanation and end with a line of the form:
ANSWER: <the answer>
If the tools cannot answer the question, end with:
ANSWER: cannot answer`;

/** OpenAI-compatible function names allow letters, digits, _ and -, up to 64 characters. */
function wireNames(tools: Tool[]): Map<string, Tool> {
  const out = new Map<string, Tool>();
  for (const t of tools) {
    let name = t.name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
    // the search function's own name is taken
    for (let i = 2; out.has(name) || name === SEARCH; i++) name = `${name.slice(0, 60)}_${i}`;
    out.set(name, t);
  }
  return out;
}

const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
const firstSentence = (s: string): string => (/^[\s\S]*?[.!?](?=\s|$)/.exec(s.trim())?.[0] ?? s.trim()).replace(/\s+/g, " ").slice(0, 200);

/** The catalogue a model sees in search mode: one line per tool, sorted so the text is the same on every request. */
function catalogue(offered: Map<string, Tool>): string {
  return [...offered].sort((a, b) => a[0].localeCompare(b[0])).map(([name, t]) => `${name}: ${firstSentence(t.description ?? "") || "(no description)"}`).join("\n");
}

/** Ranks the offered tools for a query: each query word found counts by its rarity in the catalogue, three times when it is in the name. */
export function searchTools(offered: Map<string, Tool>, query: string, max = SEARCH_MAX): string[] {
  const docs = [...offered].map(([name, t]) => ({ name, inName: new Set(words(name)), inText: new Set(words(t.description ?? "")) }));
  const idf = (w: string) => Math.log(1 + docs.length / (1 + docs.filter((d) => d.inName.has(w) || d.inText.has(w)).length));
  const q = [...new Set(words(query))];
  return docs.map((d) => ({ name: d.name, score: q.reduce((n, w) => n + idf(w) * (d.inName.has(w) ? 3 : d.inText.has(w) ? 1 : 0), 0) }))
    .filter((d) => d.score > 0).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, max).map((d) => d.name);
}

function answerOf(text: string): string {
  const m = /ANSWER:\s*([\s\S]*)$/i.exec(text);
  return (m ? m[1]! : text).trim();
}

/** What grades a rubric: a model client, or a harness asked the same question. */
export type Judge = { model: string; json(system: string, user: string): Promise<Json> };

export async function grade(task: Task, answer: string, s: Session, judge: Judge | null): Promise<{ passed: boolean | null; grader: string; detail?: string }> {
  const a = task.answer;
  if (!a) return { passed: null, grader: "none" };
  const has = (v: Json) => answer.toLowerCase().includes(String(v).toLowerCase());
  if (a.type === "contains") return { passed: has(a.value), grader: "contains" };
  if (a.type === "regex") return { passed: new RegExp(a.value ?? "", "i").test(answer), grader: "regex" };
  if (a.type === "reference") {
    try {
      const reply = await s.callTool(a.tool!, a.arguments ?? {});
      const value = js.pointer(payloadOf(resultOf(reply)), a.pointer ?? "");
      return { passed: has(typeof value === "object" ? JSON.stringify(value) : value), grader: "reference" };
    } catch (e) {
      return { passed: null, grader: "reference", detail: `no reference: ${(e as Error).message.slice(0, 120)}` };
    }
  }
  if (a.type === "rubric") {
    if (!judge) return { passed: null, grader: "rubric", detail: "no judge model" };
    const doc = await judge.json('You grade an answer against a rubric. Reply with one JSON object: {"pass": true or false, "reason": "one sentence"}.', `QUESTION\n${task.prompt}\n\nRUBRIC\n${a.rubric}\n\nANSWER\n${answer}`);
    return { passed: doc.pass === true, grader: `rubric (model:${judge.model})`, detail: String(doc.reason ?? "").slice(0, 200) };
  }
  return { passed: null, grader: "unknown" };
}

export function estimate(target: Target, tools: Tool[], runs: number): Json {
  const allowed = tools.filter((t) => target.policy.decide(t)[0]);
  const listing = estimateTokens(allowed.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })));
  const tasks = target.tasks().length;
  const base = estimateTokens(SYSTEM) + estimateTokens(target.knowledge());
  const list = estimateTokens(catalogue(wireNames(allowed))) + estimateTokens(SEARCH_SYSTEM) + estimateTokens(SEARCH_DEF);
  const loaded = allowed.length ? Math.round((listing / allowed.length) * SEARCH_MAX) : 0;
  const n = tasks * runs;
  return {
    tasks, runs_per_task: runs, tools_offered: allowed.length, listing_tokens: listing, catalogue_tokens: list,
    search: { input_tokens_at_least: n * (4 * (base + list) + 3 * loaded), assumes: `four turns a run: one search that loads ${SEARCH_MAX} tools, then three turns with them` },
    all: { input_tokens_at_least: n * 3 * (base + listing), of_which_cacheable: n * 2 * (base + listing), assumes: "three turns a run; the listing is sent on every turn and read from the endpoint's cache after the first, if it has one" },
    note: "characters divided by four; tool results not included",
  };
}

export async function run(target: Target, opts: { endpoint?: string; model?: string; judgeModel?: string; runs?: number; only?: string; withSkills?: boolean; tools?: ToolMode; log?: (l: string) => void } = {}): Promise<Json[]> {
  const endpoint = opts.endpoint ?? "main";
  const toolsMode: ToolMode = opts.tools ?? "search";
  const log = opts.log ?? console.log;
  const tasks = target.tasks().filter((t) => !opts.only || t.id.includes(opts.only));
  if (!tasks.length) throw new LlmError(`${target.id} has no tasks; add skills/<name>/tasks.json`);
  const llm = new Llm(target.policy, "results", opts.model);
  const judge = tasks.some((t) => t.answer?.type === "rubric") ? new Llm(target.policy, "results", opts.judgeModel ?? opts.model) : null;
  const file = path.join(target.dataDir(TODAY, ["evals", endpoint]), "runs.jsonl");
  const system = opts.withSkills === false || !target.skills.length ? SYSTEM : `${SYSTEM}\n\nWHAT IS KNOWN ABOUT THIS SERVER\n${target.knowledge()}`;
  await Session.use(target, endpoint, async (s) => {
    const offered = wireNames((await s.tools()).filter((t) => target.policy.decide(t)[0]));
    const def = (name: string): Json => ({ type: "function", function: { name, description: offered.get(name)!.description ?? "", parameters: offered.get(name)!.inputSchema ?? { type: "object", properties: {} } } });
    const everything = [...offered.keys()].sort().map(def);
    const prompt = toolsMode === "search" ? `${system}\n\n${SEARCH_SYSTEM}\n\nTOOL CATALOGUE\n${catalogue(offered)}` : system;
    for (const task of tasks) {
      for (let n = 1; n <= (opts.runs ?? 1); n++) {
        const before = { ...llm.usage };
        const messages: Json[] = [{ role: "system", content: prompt }, { role: "user", content: task.prompt }];
        const trajectory: Json[] = [];
        const searches: Json[] = [];
        // Search mode: the tools loaded so far, in the order they were loaded, so that the request grows at its end only.
        const loaded: string[] = [];
        let final = "", outcome = "answered", served = llm.model;
        try {
          for (let turn = 1; ; turn++) {
            const message = await llm.chat({ messages, tools: toolsMode === "search" ? [SEARCH_DEF, ...loaded.map(def)] : everything });
            served = message.served_by;
            messages.push({ role: "assistant", content: message.content ?? null, tool_calls: message.tool_calls, raw_items: message.raw_items });
            const calls: Json[] = Array.isArray(message.tool_calls) ? message.tool_calls : [];
            if (!calls.length) {
              final = String(message.content ?? "");
              break;
            }
            if (turn >= MAX_TURNS) {
              outcome = "turn_limit";
              break;
            }
            const usable = new Set(loaded);
            for (const call of calls) {
              if (toolsMode === "search" && call.function?.name === SEARCH) {
                let args: Json = {};
                try {
                  args = parseJson(String(call.function.arguments || "{}"));
                } catch (e) {
                  if (!(e instanceof LlmError)) throw e;
                }
                const named = (Array.isArray(args.names) ? args.names : []).filter((x: Json) => typeof x === "string" && offered.has(x));
                const found = [...new Set([...named, ...(typeof args.query === "string" ? searchTools(offered, args.query) : [])])].slice(0, Math.max(SEARCH_MAX, named.length));
                for (const name of found) if (!loaded.includes(name)) loaded.push(name);
                searches.push({ turn, by: named.length ? "names" : "query", query: target.policy.storeResults === "full" ? (args.query ?? null) : null, query_words: typeof args.query === "string" ? words(args.query).length : 0, returned: found.map((x) => offered.get(x)!.name) });
                messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(found.length ? { loaded: found.map((x) => (def(x) as Json).function) } : { loaded: [], note: "No tool matched. Try other words, or exact names from the catalogue." }) });
                continue;
              }
              const tool = offered.get(call.function?.name);
              const step: Json = { turn, tool: tool?.name ?? String(call.function?.name) };
              let content: string;
              try {
                if (!tool) throw new PolicyDenied("no such tool");
                if (toolsMode === "search" && !usable.has(call.function.name)) {
                  step.status = "not_loaded";
                  trajectory.push(step);
                  messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: `This tool is not loaded. Call ${SEARCH} with its exact name first, then call it in your next turn.` }) });
                  continue;
                }
                const args = parseJson(String(call.function.arguments || "{}"));
                const reply = await s.callTool(tool.name, args, { retries: 1 });
                const result = resultOf(reply);
                const { mode, sensitive } = target.policy.storage(tool.name);
                Object.assign(step, { status: classify(reply), seconds: reply.seconds, bytes: reply.bytes, arguments: mode === "shape" ? Object.keys(args) : sensitive ? redact(args) : args });
                const text = result ? JSON.stringify(result.structuredContent ?? result.content ?? result) : JSON.stringify({ error: reply.error ?? reply.message?.error ?? `HTTP ${reply.httpStatus}` });
                step.truncated = text.length > RESULT_CAP;
                content = step.truncated ? `${text.slice(0, RESULT_CAP)}\n[result cut at ${RESULT_CAP} characters]` : text;
              } catch (e) {
                if (!(e instanceof PolicyDenied || e instanceof LlmError)) throw e;
                step.status = e instanceof PolicyDenied ? "refused" : "bad_arguments";
                content = JSON.stringify({ error: e instanceof PolicyDenied ? `This tool cannot be called: ${e.message}` : "The arguments were not valid JSON." });
              }
              trajectory.push(step);
              messages.push({ role: "tool", tool_call_id: call.id, content });
            }
          }
        } catch (e) {
          if (!(e instanceof LlmError)) throw e;
          outcome = "model_error";
          final = "";
          log(`  ${e.message}`);
        }
        const answer = answerOf(final);
        const declined = /^cannot answer/i.test(answer);
        // A judge that fails must not lose a run that is already paid for.
        const graded = async () => {
          try {
            return await grade(task, answer, s, judge);
          } catch (e) {
            if (!(e instanceof LlmError)) throw e;
            log(`  not graded: ${e.message}`);
            return { passed: null, grader: "judge_error" };
          }
        };
        const g: { passed: boolean | null; grader: string; detail?: string } = outcome === "answered" && !declined ? await graded() : { passed: outcome === "answered" ? false : null, grader: declined ? "declined" : outcome };
        const called = trajectory.map((t) => t.tool);
        const expect = task.expect_tools ?? null;
        const row = {
          at: now(), task: task.id, skill: task.skill, run: n, model: llm.model, served_by: served, with_skills: system !== SYSTEM, tools_mode: toolsMode, outcome: declined ? "declined" : outcome,
          // the judge writes about the answer, and a failed reference quotes a tool error: both are result content
          passed: g.passed, grader: g.grader, grader_detail: target.policy.storeResults === "full" ? (g.detail ?? null) : null,
          first_tool_expected: expect ? expect.includes(called[0]) : null, any_tool_expected: expect ? called.some((c) => expect.includes(c)) : null,
          turns: trajectory.length ? Math.max(...trajectory.map((t) => t.turn)) + 1 : 1, tool_calls: trajectory.length, tool_errors: trajectory.filter((t) => !["ok", "empty"].includes(t.status)).length,
          searches: toolsMode === "search" ? searches : null, tools_loaded: toolsMode === "search" ? loaded.map((x) => offered.get(x)!.name) : null,
          expected_tool_loaded: toolsMode === "search" && expect ? loaded.some((x) => expect.includes(offered.get(x)!.name)) : null,
          trajectory, input_tokens: llm.usage.input - before.input, cached_input_tokens: llm.usage.cached - before.cached, output_tokens: llm.usage.output - before.output,
          answer: target.policy.storeResults === "full" ? answer : null, answer_characters: answer.length,
        };
        appendJsonl(file, row);
        log(`${task.id.padEnd(28)} run ${n}  ${String(row.outcome).padEnd(11)} passed: ${String(row.passed).padEnd(5)} calls: ${row.tool_calls}  first tool expected: ${row.first_tool_expected}  ${row.input_tokens + row.output_tokens} tokens`);
      }
    }
  });
  return readJsonl(file);
}

export function load(target: Target, endpoint: string, date: string): Json[] {
  return readJsonl(path.join(target.dataDir(date, ["evals", endpoint], false), "runs.jsonl"));
}

export function summary(runs: Json[]): Json {
  const graded = runs.filter((r) => r.passed !== null);
  // A run the model endpoint refused says nothing about the tools.
  const selected = runs.filter((r) => r.first_tool_expected !== null && r.outcome !== "model_error");
  const rate = (xs: Json[], f: (r: Json) => boolean) => (xs.length ? xs.filter(f).length / xs.length : null);
  return {
    runs: runs.length, tasks: new Set(runs.map((r) => r.task)).size, models: [...new Set(runs.map((r) => r.model))],
    task_success_rate: rate(graded, (r) => r.passed === true), graded: graded.length,
    tool_selection_accuracy: rate(selected, (r) => r.first_tool_expected === true), selection_graded: selected.length,
    mean_tool_calls: runs.length ? runs.reduce((n, r) => n + r.tool_calls, 0) / runs.length : null,
    runs_with_tool_errors: runs.filter((r) => r.tool_errors > 0).length,
    declined: runs.filter((r) => r.outcome === "declined").length,
    served_by_other_model: runs.filter((r) => r.served_by && r.served_by !== r.model).length,
    tokens: runs.reduce((n, r) => n + (r.input_tokens ?? 0) + (r.output_tokens ?? 0), 0),
    runs_without_token_counts: runs.filter((r) => r.input_tokens === null).length,
    cached_input_tokens: runs.reduce((n, r) => n + (r.cached_input_tokens ?? 0), 0),
    tools_modes: [...new Set(runs.map((r) => r.tools_mode ?? "all"))],
    harnesses: [...new Set(runs.map((r) => r.harness).filter(Boolean))],
    searches: runs.reduce((n, r) => n + (r.searches?.length ?? 0), 0),
    search_found_expected_rate: rate(runs.filter((r) => r.expected_tool_loaded !== null && r.expected_tool_loaded !== undefined && r.outcome !== "model_error"), (r) => r.expected_tool_loaded === true),
  };
}

// Fewer runs of a task than this are an anecdote: a model fails a task once for no reason at all. Then the finding is a note.
const MIN_RUNS = 3;

/** One finding per task that no run solved or whose first call was never an expected tool. */
export function findings(runs: Json[]): Finding[] {
  const out: Finding[] = [];
  const byTask = Map.groupBy(runs, (r) => r.task as string);
  for (const [task, rs] of byTask) {
    const source = `model:${rs[0].model}`;
    const graded = rs.filter((r) => r.passed !== null);
    if (graded.length && !graded.some((r) => r.passed)) out.push(finding("eval-task-unsolved", graded.length >= MIN_RUNS ? "warning" : "note", "eval", `No run of ${graded.length} solved the task "${task}".`, null, { calls: [...new Set(rs.flatMap((r) => r.trajectory.map((t: Json) => t.tool)))] }, source));
    const sel = rs.filter((r) => r.first_tool_expected !== null && r.outcome !== "model_error");
    if (sel.length && !sel.some((r) => r.first_tool_expected)) out.push(finding("eval-wrong-tool-first", sel.length >= MIN_RUNS ? "warning" : "note", "eval", `In every run of "${task}" the first call was to a tool other than the expected ones.`, null, { first: [...new Set(rs.map((r) => r.trajectory[0]?.tool ?? "(none)"))] }, source));
  }
  return out;
}
