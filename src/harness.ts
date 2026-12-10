/**
 * Model stages driven by an agent harness (a coding agent's command line) in place of a model endpoint.
 * The examiner holds no model key here: the harness brings its own model and sign-in.
 *
 *     review   `asModel` makes the harness answer the review's batches: one fresh run per batch, with no tools,
 *              so text in a listing cannot make it read or write a file. A worksheet by hand is the other way.
 *     eval     `serve` is an MCP server over stdio that the harness connects to as its only server. It lists
 *              the tools the gate allows, forwards each call through Session.request, and records the run.
 *              Two tools of its own frame a run: the harness reads the task from one and hands the answer
 *              to the other. One process is one run of one task.
 *
 * What a harness sees goes to the harness's model provider, so the policy must name the harness in
 * llm.harnesses and llm.mode must allow the stage. The name is what the caller says it is; nothing
 * can check it, so the key states an intent, as readOnlyHint does.
 *
 * A run through a harness is shaped by the harness: its system prompt, its own tool search, its
 * handling of long results. The record names the harness; token counts are not known here.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PROTOCOL_VERSION, PolicyDenied, Session, classify, resultOf } from "./client.ts";
import { grade } from "./evals.ts";
import { LlmError, parseJson } from "./llm.ts";
import type { Asker } from "./llm.ts";
import { appendJsonl, now, readJsonl, redact, writeJson } from "./records.ts";
import { safeName } from "./target.ts";
import { ROOT, TODAY } from "./target.ts";
import type { Json, Policy, Target, Task, Tool } from "./target.ts";

const RANK = { off: 0, metadata: 1, results: 2 } as const;
export const TASK_TOOL = "examiner_task";
export const ANSWER_TOOL = "examiner_answer";
export const SERVER_NAME = "examiner";
/** What the harness is started with. The task itself comes from the server, so this text is the same for every task. */
export const PROMPT = `Call the tool ${TASK_TOOL} of the MCP server "${SERVER_NAME}" and do what it says. Use only the tools of that server: no shell, no files, no web. Finish by calling ${ANSWER_TOOL}.`;

/** Throws unless the policy lets this harness do a stage that needs `need`. Nothing is shown to the harness before this. */
export function permit(policy: Policy, harness: string | undefined, need: "metadata" | "results"): string {
  if (!harness) throw new LlmError("name the harness with --harness; the policy's llm.harnesses lists the accepted ones");
  if (RANK[policy.llmMode] < RANK[need]) {
    throw new LlmError(`the policy's llm.mode is "${policy.llmMode}"; this stage shows ${need === "results" ? "tool results" : "the tool listing"} to the harness's model and needs "${need}"`);
  }
  if (!policy.llmHarnesses.includes(harness)) {
    throw new LlmError(`the policy's llm.harnesses does not name "${harness}"${policy.llmHarnesses.length ? ` (it names ${policy.llmHarnesses.join(", ")})` : "; it names none, so no harness may see this target"}`);
  }
  return harness;
}

/** For each task: the MCP server to give the harness, as a command and as an mcpServers document. */
export function plan(target: Target, opts: { harness?: string; endpoint: string; only?: string; launcher: string; withSkills?: boolean; tools: Tool[]; runs?: number; model?: string }): Json[] {
  const harness = permit(target.policy, opts.harness, "results");
  const tasks = target.tasks().filter((t) => !opts.only || t.id.includes(opts.only));
  if (!tasks.length) throw new LlmError(`${target.id} has no tasks; add skills/<name>/tasks.json`);
  // Some harnesses start an MCP server with an empty environment. The launcher needs PATH to find node, and HOME for a stored login.
  const env = Object.fromEntries(["PATH", "HOME"].filter((k) => process.env[k]).map((k) => [k, process.env[k]!]));
  // The names the server will list, as of the newest snapshot: a harness that approves MCP tools one by one needs them up front.
  const tools = [TASK_TOOL, ANSWER_TOOL, ...opts.tools.filter((t) => target.policy.decide(t)[0]).map((t) => t.name)];
  if (!Number.isInteger(opts.runs ?? 1) || (opts.runs ?? 1) < 1) throw new LlmError("--runs must be a whole number, 1 or more");
  const runs = Array.from({ length: opts.runs ?? 1 }, (_, i) => i + 1);
  // The model named here is written into the record. A default belongs to the caller that starts the harness:
  // a harness started by hand runs on whatever it was started with, and the record must not claim otherwise.
  const model = opts.model;
  return tasks.flatMap((task) => runs.map((run) => {
    // The server writes where this command would: an output root named here goes along.
    const args = ["serve", target.id, "--endpoint", opts.endpoint, "--task", task.id, "--harness", harness, "--run", String(run), ...(model ? ["--model", model] : []), ...(opts.withSkills === false ? ["--no-skills"] : []), ...(process.env.MCPE_OUT ? ["--out", path.resolve(process.env.MCPE_OUT)] : [])];
    // The mcpServers document is the form most harnesses read; the others take the command and its arguments.
    const file = path.join(target.dataDir(TODAY, ["evals", opts.endpoint, "harness"]), `${safeName(task.id)}${run > 1 ? `.${run}` : ""}.mcp.json`);
    writeJson(file, { mcpServers: { [SERVER_NAME]: { command: opts.launcher, args, env } } });
    return { task: task.id, run, prompt: PROMPT, mcp_config_file: file, command: opts.launcher, args, env, tools };
  }));
}

/**
 * How the harnesses this module can start are started, headless, with the prompt on standard input.
 * A harness that is not here is still usable by hand: `eval --harness NAME --plan` prints what to give it.
 * The reasons for each flag are in agent_docs/gotchas.md, "Agent harnesses".
 */
const toml = (s: string) => JSON.stringify(s); // a TOML basic string takes the same escapes
/** The file a harness that prints more than its answer writes its last message to, in the run's directory. */
const REPLY_FILE = "reply.txt";
interface Launcher {
  /** One run of one task, with the examiner's server as the only source of tools. */
  eval: (p: Json, model?: string) => string[];
  /** One question with no tools at all: a review batch, or a rubric to grade. */
  ask: (model?: string) => string[];
  /** Where the answer to `ask` is read: standard output, or REPLY_FILE. */
  reply: "stdout" | "file";
}
const LAUNCH: Record<string, Launcher> = {
  claude: {
    // --tools "" leaves no built-in tool. A bare name in --allowedTools would allow that tool on every path of the machine.
    eval: (p, model) => ["claude", "-p", ...(model ? ["--model", model] : []), "--mcp-config", p.mcp_config_file, "--strict-mcp-config", "--tools", "", "--allowedTools", `mcp__${SERVER_NAME}`, "--disable-slash-commands", "--no-session-persistence"],
    ask: (model) => ["claude", "-p", ...(model ? ["--model", model] : []), "--strict-mcp-config", "--tools", "", "--disable-slash-commands", "--no-session-persistence"],
    reply: "stdout",
  },
  codex: {
    // Codex keeps its shell, which no option here turns off: the sandbox stops it writing and reaching the network, not reading.
    // The two timeouts are for a target that is slow to list its tools, and for an answer that waits on a rubric being graded.
    eval: (p, model) => ["codex", "exec", "-", ...(model ? ["-m", model] : []), "--skip-git-repo-check", "--ignore-user-config", "-s", "read-only",
      "-c", `mcp_servers.${SERVER_NAME}.command=${toml(p.command)}`, "-c", `mcp_servers.${SERVER_NAME}.args=[${p.args.map(toml).join(", ")}]`,
      "-c", `mcp_servers.${SERVER_NAME}.env={ ${Object.entries(p.env as Record<string, string>).map(([k, v]) => `${k} = ${toml(v)}`).join(", ")} }`,
      "-c", `mcp_servers.${SERVER_NAME}.startup_timeout_sec=${STARTUP_TIMEOUT_S}`, "-c", `mcp_servers.${SERVER_NAME}.tool_timeout_sec=${ASK_TIMEOUT_S + 60}`,
      "-c", `mcp_servers.${SERVER_NAME}.tools={ ${p.tools.map((t: string) => `${toml(t)} = { approval_mode = "approve" }`).join(", ")} }`],
    ask: (model) => ["codex", "exec", "-", ...(model ? ["-m", model] : []), "--skip-git-repo-check", "--ignore-user-config", "-s", "read-only", "-o", REPLY_FILE],
    reply: "file",
  },
};
/** The model a harness is started with when the run names none. A harness without an entry uses its own default. */
const DEFAULT_MODEL: Record<string, string> = { claude: "sonnet" };
const modelOf = (harness: string | undefined, model: string | undefined): string | undefined => model ?? DEFAULT_MODEL[harness ?? ""];
export const launchable = (harness: string | undefined): boolean => !!harness && harness in LAUNCH;

/**
 * Runs a harness in a new empty directory with the prompt on standard input, and waits for it.
 * What the harness prints is result content, so it is not kept: only whether it ended, and how.
 */
function launch(argv: string[], prompt: string, cwd: string, timeoutS: number, drop: (string | undefined)[], keepOutput = false): Promise<{ code: number | null; timed_out: boolean; seconds: number; output: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.includes(k)));
  const started = Date.now();
  return new Promise((done, fail) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ["pipe", keepOutput ? "pipe" : "ignore", "ignore"] });
    let timedOut = false, output = "";
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    let hard: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      hard = setTimeout(() => child.kill("SIGKILL"), 10_000); // for a harness that does not end when asked to
    }, timeoutS * 1000);
    const settle = () => (clearTimeout(timer), clearTimeout(hard));
    child.on("error", (e) => {
      settle();
      fail(new LlmError(`cannot start ${argv[0]}: ${e.message}`));
    });
    child.on("close", (code) => {
      settle();
      done({ code, timed_out: timedOut, seconds: (Date.now() - started) / 1000, output });
    });
    // A harness that ends before it has read its prompt closes the pipe; that is its exit code's story, not a crash here.
    child.stdin!.on("error", () => {});
    child.stdin!.end(prompt);
  });
}

const EVAL_TIMEOUT_S = 900, ASK_TIMEOUT_S = 600, STARTUP_TIMEOUT_S = 60;

/**
 * A harness as a model: every question is a fresh headless run with no tools, in a new empty directory.
 * What it replies is read for its JSON object and not kept. The caller has passed `permit` for what the questions show.
 */
export function asModel(target: Target, harness: string, model?: string): Asker & { reviewer: string } {
  const launcher = LAUNCH[harness];
  if (!launcher) throw new LlmError(`no built-in way to start "${harness}" (built in: ${Object.keys(LAUNCH).join(", ")}); review --worksheet --harness ${harness} writes a worksheet to give it by hand`);
  const named = `${harness}${model ? `/${model}` : ""}`;
  const usage = { requests: 0, input: 0, output: 0, cached: 0 };
  const once = async (system: string, user: string): Promise<Json> => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mcpe-ask-"));
    try {
      usage.requests++;
      const ended = await launch(launcher.ask(model), `${system}\n\nReply with the JSON object and nothing else. You have no tools and need none.\n\n${user}`, cwd, ASK_TIMEOUT_S, [target.policy.llmKeyEnv], launcher.reply === "stdout");
      const file = path.join(cwd, REPLY_FILE);
      const said = launcher.reply === "stdout" ? ended.output : fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      if (!said.trim()) throw new LlmError(`${harness} gave no answer (${ended.timed_out ? `stopped after ${ASK_TIMEOUT_S} s` : `exit ${ended.code}`})`);
      return parseJson(said);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  };
  return {
    model: `harness:${named}`, reviewer: `harness:${named}`, usage, tokens: 0,
    // One more try: a harness now and then ends without an answer, or wraps it in prose that does not parse.
    json: (system, user) => once(system, user).catch((e) => {
      if (!(e instanceof LlmError)) throw e;
      return once(system, user);
    }),
  };
}

/** The model a built-in harness is started with when the run names none. */
export const startModel = (harness: string | undefined, model: string | undefined): string | undefined => modelOf(harness, model);

/** Runs every task through the harness, one fresh headless run each, and returns the day's records. */
export async function runEval(target: Target, opts: { harness?: string; endpoint: string; only?: string; launcher: string; withSkills?: boolean; tools: Tool[]; runs?: number; model?: string; log?: (l: string) => void }): Promise<Json[]> {
  const log = opts.log ?? console.log;
  const model = modelOf(opts.harness, opts.model);
  const items = plan(target, { ...opts, model });
  const launcher = LAUNCH[opts.harness!];
  if (!launcher) throw new LlmError(`no built-in way to start "${opts.harness}"; --plan prints what to start it with (built in: ${Object.keys(LAUNCH).join(", ")})`);
  const file = path.join(target.dataDir(TODAY, ["evals", opts.endpoint]), "runs.jsonl");
  for (const item of items) {
    const before = readJsonl(file).length;
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mcpe-run-"));
    try {
      const ended = await launch(launcher.eval(item, model), item.prompt, cwd, EVAL_TIMEOUT_S, [target.policy.llmKeyEnv]);
      const rows = readJsonl(file).slice(before);
      const row = rows.at(-1);
      const how = ended.timed_out ? `stopped after ${EVAL_TIMEOUT_S} s` : `exit ${ended.code}`;
      // Exit 0 is not a run: a harness can end without having started the server or called anything.
      if (!row) log(`${String(item.task).padEnd(28)} run ${item.run}  NO RECORD: the harness never reached the examiner's server (${how}, ${ended.seconds.toFixed(0)} s)`);
      else log(`${String(item.task).padEnd(28)} run ${item.run}  ${String(row.outcome).padEnd(11)} passed: ${String(row.passed).padEnd(5)} calls: ${row.tool_calls}  first tool expected: ${row.first_tool_expected}  ${ended.seconds.toFixed(0)} s${ended.code === 0 && !ended.timed_out ? "" : `  (${how})`}`);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
  return readJsonl(file);
}

const text = (s: string, isError = false): Json => ({ content: [{ type: "text", text: s }], ...(isError ? { isError: true } : {}) });

/**
 * Serves one run of one task to a harness over stdio, until the harness closes the stream.
 * Standard output carries the protocol only; anything else this process prints goes to standard error.
 */
export async function serve(target: Target, opts: { endpoint: string; task?: string; harness?: string; run?: number; model?: string; withSkills?: boolean }): Promise<Json> {
  const harness = permit(target.policy, opts.harness, "results");
  const task: Task | undefined = target.tasks().find((t) => t.id === opts.task);
  if (!task) throw new LlmError(`no task "${opts.task ?? ""}" in ${target.id}; its tasks are ${target.tasks().map((t) => t.id).join(", ") || "(none)"}`);
  console.log = console.error;
  const file = path.join(target.dataDir(TODAY, ["evals", opts.endpoint]), "runs.jsonl");
  const withSkills = opts.withSkills !== false && target.skills.length > 0;
  const send = (message: Json) => process.stdout.write(JSON.stringify(message) + "\n");

  return Session.use(target, opts.endpoint, async (s) => {
    const offered = new Map<string, Tool>((await s.tools()).filter((t) => target.policy.decide(t)[0]).map((t) => [t.name, t]));
    for (const own of [TASK_TOOL, ANSWER_TOOL]) if (offered.has(own)) throw new LlmError(`the target has a tool named ${own}, which this server needs for itself`);
    const own: Tool[] = [
      { name: TASK_TOOL, description: "Returns the task to solve with the tools of this server. Call it first.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      { name: ANSWER_TOOL, description: `Hands in the final answer and ends the run. Call it once. If the tools cannot answer the task, hand in "CANNOT ANSWER: " and the reason.`, inputSchema: { type: "object", properties: { answer: { type: "string", description: "The answer, as short as the task allows." } }, required: ["answer"] } },
    ];
    const brief = `${task.prompt}\n\nSolve this with the tools of this server and nothing else. Do not guess what a tool would return. When you have the answer, call ${ANSWER_TOOL} with it. If the tools cannot answer, call ${ANSWER_TOOL} with "CANNOT ANSWER: " and the reason.${withSkills ? `\n\nWHAT IS KNOWN ABOUT THIS SERVER\n${target.knowledge()}` : ""}`;

    // A harness started inside this repository can read its instruction files, and tasks.json with the expected answers.
    const inRepository = !path.relative(ROOT, process.cwd()).startsWith("..");
    if (inRepository) console.error("serve: the harness was started inside the examiner's repository; start it in an empty directory, or its run is shaped by this repository's files");
    const trajectory: Json[] = [];
    let asked = false, answer: string | null = null, row: Json = null, client: Json = null;
    const record = (g: { passed: boolean | null; grader: string; detail?: string }, outcome: string): Json => {
      if (row) return row;
      const called = trajectory.map((t) => t.tool);
      const expect = task.expect_tools ?? null;
      const model = `harness:${harness}${opts.model ? `/${opts.model}` : ""}`;
      row = {
        at: now(), task: task.id, skill: task.skill, run: opts.run ?? 1, model, served_by: model, harness, harness_client: client, started_in_repository: inRepository, with_skills: withSkills, tools_mode: "harness", outcome,
        passed: g.passed, grader: g.grader, grader_detail: target.policy.storeResults === "full" ? (g.detail ?? null) : null,
        first_tool_expected: expect ? expect.includes(called[0]) : null, any_tool_expected: expect ? called.some((c) => expect.includes(c)) : null,
        task_read: asked, turns: null, tool_calls: trajectory.length, tool_errors: trajectory.filter((t) => !["ok", "empty"].includes(t.status)).length,
        searches: null, tools_loaded: null, expected_tool_loaded: null,
        trajectory, input_tokens: null, cached_input_tokens: null, output_tokens: null,
        answer: target.policy.storeResults === "full" ? answer : null, answer_characters: answer?.length ?? 0,
      };
      appendJsonl(file, row);
      return row;
    };
    // A harness that is stopped from outside still leaves a record of what it called.
    const cut = () => {
      // Stopped while its answer was being graded: the answer was given, only the grade is missing.
      if (answer !== null) record({ passed: null, grader: "judge_error" }, /^cannot answer/i.test(answer) ? "declined" : "answered");
      else record({ passed: null, grader: "no_answer" }, "no_answer");
      process.exit(0);
    };
    process.once("SIGTERM", cut);
    process.once("SIGINT", cut);

    // Calls to the target that have not answered yet. An answer handed in meanwhile waits for them, so the record is whole.
    const inflight = new Set<Promise<Json>>();
    const forward = async (tool: Tool, args: Json, step: Json): Promise<Json> => {
      try {
        const reply = await s.callTool(tool.name, args ?? {}, { retries: 1 });
        const { mode, sensitive } = target.policy.storage(tool.name);
        Object.assign(step, { status: classify(reply), seconds: reply.seconds, bytes: reply.bytes, arguments: mode === "shape" ? Object.keys(args ?? {}) : sensitive ? redact(args ?? {}) : (args ?? {}) });
        return resultOf(reply) ?? text(JSON.stringify({ error: reply.error ?? reply.message?.error ?? `HTTP ${reply.httpStatus}` }), true);
      } catch (e) {
        if (!(e instanceof PolicyDenied)) throw e;
        step.status = "refused";
        return text(`This tool cannot be called: ${e.message}`, true);
      }
    };

    const call = async (name: string, args: Json): Promise<Json> => {
      if (name === TASK_TOOL) {
        asked = true;
        return text(brief);
      }
      if (row || answer !== null) return text("The run is over: an answer was handed in. Stop.", true);
      if (name === ANSWER_TOOL) {
        if (typeof args?.answer !== "string" || !args.answer.trim()) return text("examiner_answer needs the argument `answer`, a text.", true);
        const given: string = args.answer.trim();
        answer = given;
        await Promise.allSettled([...inflight]);
        const declined = /^cannot answer/i.test(given);
        let g: { passed: boolean | null; grader: string; detail?: string };
        try {
          g = declined ? { passed: false, grader: "declined" } : await grade(task, given, s, task.answer?.type === "rubric" && launchable(harness) ? asModel(target, harness, opts.model) : null);
        } catch (e) {
          if (!(e instanceof LlmError || e instanceof PolicyDenied)) throw e;
          g = { passed: null, grader: "judge_error" };
        }
        record(g, declined ? "declined" : "answered");
        return text("Recorded. The run is over; stop here.");
      }
      const tool = offered.get(name);
      const step: Json = { turn: trajectory.length + 1, tool: name };
      trajectory.push(step);
      if (!tool) {
        step.status = "refused";
        return text(`This server has no tool named ${name}.`, true);
      }
      const p = forward(tool, args, step);
      inflight.add(p);
      try {
        return await p;
      } finally {
        inflight.delete(p);
      }
    };

    const handle = async (m: Json): Promise<void> => {
      if (m?.jsonrpc !== "2.0" || typeof m.method !== "string") return;
      const reply = (result: Json) => m.id !== undefined && send({ jsonrpc: "2.0", id: m.id, result });
      if (m.method === "initialize") {
        client = m.params?.clientInfo && typeof m.params.clientInfo === "object" ? { name: String(m.params.clientInfo.name ?? "").slice(0, 80), version: String(m.params.clientInfo.version ?? "").slice(0, 40) } : null;
        return void reply({ protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "mcp-examiner", version: "0.1" }, instructions: `Call ${TASK_TOOL} first. It returns the task. Use only this server's tools, then call ${ANSWER_TOOL} once.` });
      }
      if (m.method === "ping") return void reply({});
      if (m.method === "tools/list") return void reply({ tools: [...own, ...offered.values()] });
      if (m.method === "tools/call") return void reply(await call(String(m.params?.name ?? ""), m.params?.arguments));
      if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
    };

    const pending = new Set<Promise<void>>();
    await new Promise<void>((done) => {
      readline.createInterface({ input: process.stdin }).on("line", (line) => {
        let m: Json;
        try {
          m = JSON.parse(line);
        } catch {
          return void send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        }
        const p: Promise<void> = handle(m).catch((e) => {
          console.error(`serve: ${(e as Error).message}`);
          if (m?.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error" } });
        }).finally(() => pending.delete(p));
        pending.add(p);
      }).on("close", done);
    });
    await Promise.all(pending);
    return record({ passed: null, grader: "no_answer" }, "no_answer");
  });
}
