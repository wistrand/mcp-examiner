/**
 * Targets: the policy document and the skills of one MCP server under analysis.
 *
 * A target is a directory targets/<id>/ with
 *     policy.md                       JSON front matter between `---json` and `---` (enforced here), then prose (the why)
 *     skills/<name>/SKILL.md          Agent Skills format: YAML front matter with name and description, then the body
 *     skills/<name>/fixtures.json     optional: known-good tool arguments
 *     skills/<name>/tasks.json        optional: evaluation tasks
 *
 * Policy.decide() is the rule for which tools may be called. client.ts applies it to every request.
 * An unknown key in the front matter is an error: a misspelled `deny` must not turn into no deny list.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Json = any;

export interface Tool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Json;
  outputSchema?: Json;
  annotations?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Endpoint {
  transport: "stdio" | "streamable-http";
  url?: string;
  command?: string[];
  env?: Record<string, string>;
  headers_env?: Record<string, string>;
  /** "own": this endpoint has its own OAuth login, apart from the one of auth.endpoint. */
  login?: "own";
  /** Scopes to ask for at this endpoint's own login. */
  scopes?: string[];
}

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const TARGETS = path.join(ROOT, "targets");
/** Targets kept out of the repository: the same layout, in a directory git ignores. */
export const TARGETS_LOCAL = path.join(ROOT, "targets-local");

/** Where a target lives. A target in both directories is an error: nothing should depend on which one wins. */
export function targetDir(id: string): string {
  const [local, shared] = [TARGETS_LOCAL, TARGETS].map((d) => path.join(d, id));
  const has = (d: string) => fs.existsSync(path.join(d, "policy.md"));
  if (has(local) && has(shared)) throw new TargetError(`target ${id} exists in both targets/ and targets-local/; keep one`);
  return has(local) ? local : shared;
}
export const TODAY = new Date().toLocaleDateString("sv-SE"); // local date as YYYY-MM-DD

/** Local date and time as YYYY-MM-DDTHHMMSS: the part of a snapshot's or a report's file name that orders it. */
export function stamp(at: Date = new Date()): string {
  return at.toLocaleString("sv-SE").replace(" ", "T").replace(/:/g, "");
}

/** Where output goes when the policy does not say: out/<target>/ here, or under MCPE_OUT (the --out option sets it). */
export function outRoot(): string {
  return process.env.MCPE_OUT ? path.resolve(process.env.MCPE_OUT) : path.join(ROOT, "out");
}

const CALL_MODES = ["none", "read-only", "listed"] as const;
const STORE_MODES = ["full", "redacted", "shape"] as const;
const LLM_MODES = ["off", "metadata", "results"] as const;
export const LLM_APIS = ["chat-completions", "responses"] as const;
const CLASSIFICATIONS = ["public", "internal", "confidential", "restricted"] as const;
const TRANSPORTS = ["stdio", "streamable-http"] as const;
const AUTH_METHODS = ["none", "bearer", "oauth"] as const;

const KEYS: Record<string, string[]> = {
  "": ["schema", "id", "name", "protocol_version", "endpoints", "auth", "calls", "data", "llm", "output"],
  output: ["dir", "snapshots", "data", "reports"],
  endpoint: ["transport", "url", "command", "env", "headers_env", "login", "scopes"],
  auth: ["method", "token_env", "client_name", "client_id", "callback_port", "redirect_uri", "scopes", "endpoint"],
  calls: ["mode", "allow", "deny", "operations", "max_calls", "min_interval_ms", "timeout_s"],
  operation: ["argument", "allow", "deny"],
  data: ["classification", "store_results", "redact_tools"],
  llm: ["mode", "base_url", "api_key_env", "model", "api", "headers", "params", "max_tokens_per_run", "harnesses"],
};

export class TargetError extends Error {}

/** [front matter text, body] of a file whose first line is `open` and whose front matter ends at a `---` line. */
export function frontMatter(file: string, open: string): [string, string] {
  const text = fs.readFileSync(file, "utf8");
  if (!text.startsWith(open + "\n")) throw new TargetError(`${file}: must start with a ${open} line`);
  const end = text.indexOf("\n---\n", open.length);
  if (end < 0) throw new TargetError(`${file}: no closing --- line`);
  return [text.slice(open.length + 1, end + 1), text.slice(end + 5).replace(/^\n+/, "")];
}

function check(table: Json, kind: string, where: string, file: string): void {
  if (table === null || typeof table !== "object" || Array.isArray(table)) throw new TargetError(`${file}: ${where} must be an object`);
  const unknown = Object.keys(table).filter((k) => !KEYS[kind]!.includes(k));
  if (unknown.length) throw new TargetError(`${file}: unknown key(s) in ${where || "the top level"}: ${unknown.sort().join(", ")}`);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string, file: string): T {
  if (!allowed.includes(value as T)) throw new TargetError(`${file}: ${what} must be one of ${allowed.join(", ")}; got ${JSON.stringify(value)}`);
  return value as T;
}

function strings(value: unknown, what: string, file: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new TargetError(`${file}: ${what} must be a list of strings`);
  return value as string[];
}

/** * is any run of characters, ? is one. Case is ignored, so a deny pattern cannot be missed by a capital. No character classes. */
export function globMatch(name: string, pattern: string): boolean {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`, "i").test(name);
}

/** The enforced half of policy.md. Every default is the restrictive one. */
export class Policy {
  file: string;
  prose: string;
  id: string;
  name: string;
  protocolVersion: string | undefined;
  endpoints: Record<string, Endpoint>;
  authMethod: (typeof AUTH_METHODS)[number];
  tokenEnv: string | undefined;
  clientName: string;
  /** A client the authorization server already knows, for one that registers none on request; null to register one. */
  clientId: string | null;
  /** The local port that client's redirect address names; null for the default. */
  callbackPort: number | null;
  redirectUri: string | null;
  scopes: string[];
  authEndpoint: string;
  callMode: (typeof CALL_MODES)[number];
  /** Where this target's output goes: `dir` replaces out/<target>/; the others name its three parts. */
  output: { dir?: string; snapshots: string; data: string; reports: string };
  allow: string[];
  deny: string[];
  /** Dispatch tools: a tool that runs one of many operations, chosen by an argument. Judged per call. */
  operations: { tool: string; argument: string; allow: string[]; deny: string[] }[];
  maxCalls: number;
  minIntervalMs: number;
  timeoutMs: number;
  classification: (typeof CLASSIFICATIONS)[number];
  storeResults: (typeof STORE_MODES)[number];
  redactTools: string[];
  llmMode: (typeof LLM_MODES)[number];
  llmBaseUrl: string | undefined;
  /** The name of the environment variable that holds the model key. Never the key. */
  llmKeyEnv: string | undefined;
  /** The agent harnesses that may drive a model stage on this target, by name. Empty: none may. */
  llmHarnesses: string[];
  /** The model used when the run names none. */
  llmModel: string | undefined;
  /** Extra request headers for the model endpoint: name to value, a value "$env:NAME" being read from the environment. */
  llmHeaders: Record<string, string>;
  /** The wire format of the model endpoint: chat completions, or the Responses API. */
  llmApi: (typeof LLM_APIS)[number];
  /** Extra fields of the request body for the model endpoint, such as a reasoning setting. */
  llmParams: Record<string, Json>;
  llmMaxTokens: number;

  constructor(file: string) {
    this.file = file;
    const [raw, prose] = frontMatter(file, "---json");
    this.prose = prose;
    let doc: Json;
    try {
      doc = JSON.parse(raw);
    } catch (e) {
      throw new TargetError(`${file}: front matter is not valid JSON: ${(e as Error).message}`);
    }
    check(doc, "", "", file);
    if (doc.schema !== 1) throw new TargetError(`${file}: schema must be 1`);
    this.id = String(doc.id ?? "");
    this.name = String(doc.name ?? this.id);
    this.protocolVersion = doc.protocol_version;

    this.endpoints = doc.endpoints ?? {};
    if (typeof this.endpoints !== "object" || Array.isArray(this.endpoints)) throw new TargetError(`${file}: endpoints must be an object`);
    if (!Object.keys(this.endpoints).length) throw new TargetError(`${file}: at least one endpoint is required under endpoints`);
    for (const [name, ep] of Object.entries(this.endpoints)) {
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) throw new TargetError(`${file}: an endpoint name is 1 to 32 characters from a-z, 0-9 and -; got ${name}`);
      check(ep, "endpoint", `endpoints.${name}`, file);
      oneOf(ep.transport, TRANSPORTS, `endpoints.${name}.transport`, file);
      if (ep.login !== undefined && ep.login !== "own") throw new TargetError(`${file}: endpoints.${name}.login can only be "own"`);
      if (ep.scopes !== undefined) ep.scopes = strings(ep.scopes, `endpoints.${name}.scopes`, file);
      if (ep.transport === "stdio" && !(Array.isArray(ep.command) && ep.command.length)) throw new TargetError(`${file}: endpoints.${name}.command must be a non-empty list for stdio`);
      if (ep.transport === "streamable-http" && !/^https?:\/\//.test(String(ep.url ?? ""))) throw new TargetError(`${file}: endpoints.${name}.url must be an http(s) URL`);
    }

    const auth = doc.auth ?? {};
    check(auth, "auth", "auth", file);
    this.authMethod = oneOf(auth.method ?? "none", AUTH_METHODS, "auth.method", file);
    this.tokenEnv = auth.token_env;
    this.clientName = auth.client_name ?? "mcp-examiner";
    // RFC 6749 allows any printable ASCII in a client id; a URL is one form of it.
    if (auth.client_id !== undefined && (typeof auth.client_id !== "string" || !/^[\x21-\x7e]{1,200}$/.test(auth.client_id))) throw new TargetError(`${file}: auth.client_id must be a client id as the authorization server gave it: 1 to 200 printable ASCII characters, no space`);
    if (auth.callback_port !== undefined && !(Number.isInteger(auth.callback_port) && auth.callback_port >= 1024 && auth.callback_port <= 65535)) throw new TargetError(`${file}: auth.callback_port must be a port from 1024 to 65535`);
    this.clientId = auth.client_id ?? null;
    this.callbackPort = auth.callback_port ?? null;
    // The whole redirect address, for a registered client whose address is not http://127.0.0.1:<port>/callback. Loopback only.
    if (auth.redirect_uri !== undefined) {
      const m = typeof auth.redirect_uri === "string" ? /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{4,5})\/[\w\/.~-]*$/.exec(auth.redirect_uri) : null;
      // The digits are checked as a number: 0080 is the default port to a URL parser, and it would listen on a random one.
      const port = m ? Number(m[1]) : 0;
      if (!m || m[1]!.startsWith("0") || port < 1024 || port > 65535) throw new TargetError(`${file}: auth.redirect_uri must be http://127.0.0.1:<port>/<path> or http://localhost:<port>/<path>, with a port from 1024 to 65535`);
      if (auth.callback_port !== undefined && auth.callback_port !== port) throw new TargetError(`${file}: auth.callback_port is ${auth.callback_port} and auth.redirect_uri names port ${port}; keep one`);
    }
    this.redirectUri = auth.redirect_uri ?? null;
    this.scopes = strings(auth.scopes, "auth.scopes", file);
    this.authEndpoint = auth.endpoint ?? Object.keys(this.endpoints)[0]!;
    if (this.authMethod === "bearer" && !this.tokenEnv) throw new TargetError(`${file}: auth.method bearer needs auth.token_env, the name of an environment variable`);

    const calls = doc.calls ?? {};
    check(calls, "calls", "calls", file);
    this.callMode = oneOf(calls.mode ?? "none", CALL_MODES, "calls.mode", file);
    this.allow = strings(calls.allow, "calls.allow", file);
    this.deny = strings(calls.deny, "calls.deny", file);
    this.operations = Object.entries(calls.operations ?? {}).map(([tool, o]: [string, Json]) => {
      check(o, "operation", `calls.operations.${tool}`, file);
      if (typeof o.argument !== "string" || !o.argument) throw new TargetError(`${file}: calls.operations.${tool}.argument must name the argument that selects the operation`);
      return { tool, argument: o.argument, allow: strings(o.allow, `calls.operations.${tool}.allow`, file), deny: strings(o.deny, `calls.operations.${tool}.deny`, file) };
    });
    // A limit that is not a number would compare false against everything and cap nothing.
    const limit = (value: Json, fallback: number, key: string, least = 0): number => {
      if (value === undefined) return fallback;
      if (typeof value !== "number" || !Number.isFinite(value) || value < least) throw new TargetError(`${file}: ${key} must be a number of at least ${least}`);
      return value;
    };
    this.maxCalls = limit(calls.max_calls, 500, "calls.max_calls");
    this.minIntervalMs = limit(calls.min_interval_ms, 0, "calls.min_interval_ms");
    this.timeoutMs = limit(calls.timeout_s, 60, "calls.timeout_s", 1) * 1000;

    const data = doc.data ?? {};
    check(data, "data", "data", file);
    this.classification = oneOf(data.classification ?? "restricted", CLASSIFICATIONS, "data.classification", file);
    this.storeResults = oneOf(data.store_results ?? "shape", STORE_MODES, "data.store_results", file);
    this.redactTools = strings(data.redact_tools, "data.redact_tools", file);

    const llm = doc.llm ?? {};
    check(llm, "llm", "llm", file);
    this.llmMode = oneOf(llm.mode ?? "off", LLM_MODES, "llm.mode", file);
    this.llmBaseUrl = llm.base_url;
    for (const k of ["base_url", "api_key_env", "model"]) if (llm[k] !== undefined && (typeof llm[k] !== "string" || !llm[k])) throw new TargetError(`${file}: llm.${k} must be a non-empty string`);
    if (llm.api_key_env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(llm.api_key_env)) throw new TargetError(`${file}: llm.api_key_env is the name of an environment variable, not the key itself`);
    this.llmKeyEnv = llm.api_key_env;
    this.llmModel = llm.model;
    const harnesses = llm.harnesses ?? [];
    if (!Array.isArray(harnesses) || harnesses.some((h) => typeof h !== "string" || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(h))) throw new TargetError(`${file}: llm.harnesses is a list of harness names: lower-case letters, digits, ".", "_" and "-"`);
    this.llmHarnesses = harnesses;
    this.llmApi = oneOf(llm.api ?? "chat-completions", LLM_APIS, "llm.api", file);
    const headers = llm.headers ?? {};
    if (typeof headers !== "object" || headers === null || Array.isArray(headers)) throw new TargetError(`${file}: llm.headers is an object of header name to value`);
    for (const [name, value] of Object.entries(headers)) {
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) throw new TargetError(`${file}: llm.headers: "${name}" is not a header name`);
      if (/^(authorization|content-type)$/i.test(name)) throw new TargetError(`${file}: llm.headers cannot set ${name}; the key comes from llm.api_key_env`);
      if (typeof value !== "string" || !value || /[\r\n]/.test(value)) throw new TargetError(`${file}: llm.headers.${name} must be a non-empty string on one line`);
    }
    this.llmHeaders = headers as Record<string, string>;
    // A key named for one endpoint must not be sendable to another: without a pin, MCPE_LLM_BASE_URL or the default would get it.
    const secret = llm.api_key_env !== undefined || Object.values(headers).some((v) => String(v).startsWith("$env:"));
    if (secret && !llm.base_url) throw new TargetError(`${file}: llm.api_key_env and "$env:" headers need llm.base_url, so that the key goes to that endpoint only`);
    if (llm.base_url !== undefined && !URL.canParse(llm.base_url)) throw new TargetError(`${file}: llm.base_url is not a URL`);
    const params = llm.params ?? {};
    if (typeof params !== "object" || params === null || Array.isArray(params)) throw new TargetError(`${file}: llm.params is an object of request body fields`);
    for (const k of ["model", "messages", "tools", "response_format"]) if (k in params) throw new TargetError(`${file}: llm.params cannot set ${k}; the stage sets it`);
    this.llmParams = params;
    this.llmMaxTokens = limit(llm.max_tokens_per_run, 500_000, "llm.max_tokens_per_run");

    const output = doc.output ?? {};
    check(output, "output", "output", file);
    for (const k of KEYS.output!) if (output[k] !== undefined && (typeof output[k] !== "string" || !output[k])) throw new TargetError(`${file}: output.${k} must be a path`);
    this.output = { dir: output.dir, snapshots: output.snapshots ?? "snapshots", data: output.data ?? "data", reports: output.reports ?? "reports" };
  }

  /** The endpoint whose OAuth login a session on `name` uses: its own when it says so, else auth.endpoint. */
  loginOf(name?: string): string {
    return name && this.endpoints[name]?.login === "own" ? name : this.authEndpoint;
  }

  endpoint(name: string): Endpoint {
    const ep = this.endpoints[name];
    if (!ep) throw new TargetError(`${this.file}: no endpoint named ${name}; it has ${Object.keys(this.endpoints).join(", ")}`);
    return ep;
  }

  /** [may this tool be called, why]. `tool` is an entry of tools/list as the server sends it now. */
  decide(tool: Tool): [boolean, string] {
    const name = tool.name ?? "";
    const hints = tool.annotations ?? {};
    let hit = this.deny.find((p) => globMatch(name, p));
    if (hit) return [false, `calls.deny matches (${hit})`];
    if (this.callMode === "none") return [false, "calls.mode is none"];
    hit = this.allow.find((p) => globMatch(name, p));
    const per = this.dispatch(name) ? "; each call judged by calls.operations" : "";
    if (hit) return [true, `calls.allow matches (${hit})${per}`];
    if (this.callMode === "listed") return [false, "calls.mode is listed and calls.allow does not match"];
    if (hints.readOnlyHint === true && hints.destructiveHint !== true) return [true, `readOnlyHint is true${per}`];
    return [false, "readOnlyHint is not true and calls.allow does not match"];
  }

  /** The calls.operations entry for a dispatch tool, or null. */
  dispatch(toolName: string): Policy["operations"][number] | null {
    return this.operations.find((o) => globMatch(toolName, o.tool)) ?? null;
  }

  /**
   * [may this call be sent, why]. For most tools this is decide(). A dispatch tool must pass decide()
   * and then its selecting argument must match the entry's allow list and not its deny list. A missing
   * or non-text argument is refused: what cannot be judged is not sent.
   */
  decideCall(tool: Tool, args: Json): [boolean, string] {
    const [ok, why] = this.decide(tool);
    const d = this.dispatch(tool.name ?? "");
    if (!ok || !d) return [ok, why];
    const at = `calls.operations.${d.tool}`;
    const value = args?.[d.argument];
    if (typeof value !== "string" || !value) return [false, `${at}: the argument ${d.argument} is missing or not text`];
    let hit = d.deny.find((p) => globMatch(value, p));
    if (hit) return [false, `${at}.deny matches ${d.argument} "${value}" (${hit})`];
    hit = d.allow.find((p) => globMatch(value, p));
    if (hit) return [true, `${why}; ${at}.allow matches ${d.argument} "${value}"`];
    return [false, `${at}.allow does not match ${d.argument} "${value}"`];
  }

  /** How a result of this tool is stored (full, redacted or shape), and whether its arguments are redacted too. */
  storage(toolName: string): { mode: "full" | "redacted" | "shape"; sensitive: boolean } {
    const sensitive = this.redactTools.some((p) => globMatch(toolName, p));
    return { mode: sensitive && this.storeResults === "full" ? "redacted" : this.storeResults, sensitive };
  }
}

/** name and description from a SKILL.md front matter: plain `key: value` lines with indented continuations. */
function yamlHead(raw: string, file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let key: string | null = null;
  for (const line of raw.split("\n")) {
    const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (m) {
      key = m[1]!;
      const value = m[2]!.trim();
      out[key] = [">", "|", ">-", "|-"].includes(value) ? "" : value.replace(/^["']|["']$/g, "");
    } else if (key && /^[ \t]/.test(line)) {
      out[key] = `${out[key]} ${line.trim()}`.trim();
    }
  }
  for (const need of ["name", "description"]) if (!out[need]) throw new TargetError(`${file}: front matter needs ${need}`);
  return out;
}

export interface Fixture {
  tool: string;
  id?: string;
  arguments?: Record<string, Json>;
  save?: Record<string, string | string[]>;
  skill: string;
}

export interface Task {
  id: string;
  prompt: string;
  expect_tools?: string[];
  answer?: { type: "contains" | "regex" | "reference" | "rubric"; value?: string; tool?: string; arguments?: Record<string, Json>; pointer?: string; rubric?: string };
  skill: string;
}

export class Skill {
  dir: string;
  name: string;
  description: string;
  body: string;
  fixtures: Fixture[];
  tasks: Task[];

  constructor(dir: string) {
    this.dir = dir;
    const file = path.join(dir, "SKILL.md");
    const [raw, body] = frontMatter(file, "---");
    const head = yamlHead(raw, file);
    this.name = head.name!;
    this.description = head.description!;
    this.body = body;
    if (this.name !== path.basename(dir)) throw new TargetError(`${file}: name must equal its directory name, ${path.basename(dir)}`);
    this.fixtures = this.rows("fixtures.json", "calls") as Fixture[];
    this.tasks = this.rows("tasks.json", "tasks") as Task[];
  }

  private rows(filename: string, key: string): Json[] {
    const file = path.join(this.dir, filename);
    if (!fs.existsSync(file)) return [];
    let doc: Json;
    try {
      doc = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw new TargetError(`${file}: not valid JSON: ${(e as Error).message}`);
    }
    if (!Array.isArray(doc?.[key])) throw new TargetError(`${file}: expected {"${key}": [...]}`);
    return doc[key].map((row: Json) => ({ ...row, skill: this.name }));
  }
}

export class Target {
  id: string;
  dir: string;
  policy: Policy;
  skills: Skill[];

  constructor(id: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id ?? "")) throw new TargetError("a target id is 1 to 48 characters from a-z, 0-9 and -");
    this.id = id;
    this.dir = targetDir(id);
    const file = path.join(this.dir, "policy.md");
    if (!fs.existsSync(file)) throw new TargetError(`no policy document at ${path.relative(ROOT, file)}; start one with: ./mcp-examiner new ${id}`);
    this.policy = new Policy(file);
    if (this.policy.id !== id) throw new TargetError(`${file}: id is "${this.policy.id}", the directory is "${id}"`);
    const skillsDir = path.join(this.dir, "skills");
    const names = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).sort() : [];
    this.skills = names.filter((n) => fs.existsSync(path.join(skillsDir, n, "SKILL.md"))).map((n) => new Skill(path.join(skillsDir, n)));
  }

  fixtures(): Fixture[] {
    return this.skills.flatMap((s) => s.fixtures);
  }

  tasks(): Task[] {
    return this.skills.flatMap((s) => s.tasks);
  }

  /** The skill bodies as one text, for a model that reviews or uses the target's tools. */
  knowledge(): string {
    return this.skills.map((s) => `## Skill: ${s.name}\n${s.description}\n\n${s.body.trim()}`).join("\n\n");
  }

  /** The target's style.md, or null when it has none. Read by src/style.ts. */
  styleFile(): string | null {
    const file = path.join(this.dir, "style.md");
    return fs.existsSync(file) ? file : null;
  }

  /**
   * The directory that holds everything the examiner writes about this target. In order: MCPE_OUT
   * (or --out) names a root and the target takes <root>/<id>/; else `output.dir` in the policy,
   * relative to the repository; else out/<id>/.
   */
  outDir(): string {
    if (process.env.MCPE_OUT) return path.join(outRoot(), this.id);
    return this.policy.output.dir ? path.resolve(ROOT, this.policy.output.dir) : path.join(outRoot(), this.id);
  }

  snapshotsDir(): string {
    return path.resolve(this.outDir(), this.policy.output.snapshots);
  }

  /** A directory under the data directory of `date`, created unless make is false. */
  dataDir(date: string, parts: string[], make = true): string {
    const dir = path.resolve(this.outDir(), this.policy.output.data, date, ...parts);
    if (make) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Where `pack` writes its zip files. */
  packsDir(): string {
    return path.join(this.outDir(), "packs");
  }

  /** True for a target under targets-local/, which git ignores and nothing of which may enter the repository. */
  get local(): boolean {
    return !path.relative(TARGETS_LOCAL, this.dir).startsWith("..");
  }

  /** Where reports are written. MCPE_REPORTS names another directory for a build that should not land among the kept ones. */
  reportsDir(): string {
    if (process.env.MCPE_REPORTS) return path.resolve(process.env.MCPE_REPORTS);
    return path.resolve(this.outDir(), this.policy.output.reports);
  }
}

export function allTargetIds(): string[] {
  const ids = [TARGETS, TARGETS_LOCAL].flatMap((dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => !/^[_.]/.test(d) && fs.existsSync(path.join(dir, d, "policy.md"))) : []));
  return [...new Set(ids)].sort();
}

/** A tool name as a file name. */
export function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 150);
}
