/**
 * MCP client for analysis: stdio and Streamable HTTP, and the gate every request passes.
 *
 * Session.request() is the only way a message reaches a server. It lets a fixed set of protocol
 * methods through and sends tools/call only when the target's policy allows the tool, judged on the
 * entry the server lists now, not on a snapshot. Any other method is refused.
 */
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import * as auth from "./auth.ts";
import { isObject, sleep } from "./records.ts";
import { ROOT } from "./target.ts";
import type { Endpoint, Json, Policy, Target, Tool } from "./target.ts";

export const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "mcp-examiner", version: "0.1" };
const USER_AGENT = "mcp-examiner/0.1";
const SAFE_METHODS = new Set(["initialize", "ping", "tools/list", "prompts/list", "resources/list", "resources/templates/list"]);
export const UNKNOWN_METHOD = "mcp-examiner/no-such-method"; // conformance: how an unknown method is answered
export const UNKNOWN_TOOL = "mcp_examiner_no_such_tool"; // conformance: how an unknown tool is answered
const TRANSIENT_HTTP = [502, 503, 504];

export class PolicyDenied extends Error {}
export class TransportError extends Error {}

/** One answer: the JSON-RPC message if any, and how it travelled. */
export interface Reply {
  message: Json | null;
  httpStatus: number | null;
  bytes: number;
  seconds: number;
  error: string | null;
  attempts?: number;
}

interface Sent {
  status: number | null;
  messages: Json[];
  bytes: number;
}

interface Transport {
  protocol: string | null;
  sessionId?: string | null;
  send(payload: Json, timeoutMs: number): Promise<Sent>;
  close(): Promise<void>;
}

/** JSON-RPC messages from a JSON body or an SSE stream. */
export function parseMessages(contentType: string, body: string): Json[] {
  const out: Json[] = [];
  if (contentType.includes("text/event-stream")) {
    let data: string[] = [];
    for (const line of [...body.split(/\r?\n/), ""]) {
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      else if (!line && data.length) {
        out.push(JSON.parse(data.join("\n")));
        data = [];
      }
    }
  } else if (body.trim()) {
    const parsed = JSON.parse(body);
    out.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  }
  return out;
}

class HttpTransport implements Transport {
  protocol: string | null = null;
  sessionId: string | null = null;
  private target: Target;
  private name: string;
  private url: string;
  private extra: Record<string, string> = {};

  constructor(target: Target, endpoint: Endpoint, name: string) {
    this.target = target;
    this.name = name;
    this.url = endpoint.url!;
    for (const [header, env] of Object.entries(endpoint.headers_env ?? {})) {
      if (!process.env[env]) throw new TransportError(`the environment variable ${env} (header ${header}) is not set`);
      this.extra[header] = process.env[env]!;
    }
  }

  private async post(payload: Json, token: string | null, timeoutMs: number): Promise<{ status: number; headers: Headers; body: string }> {
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": USER_AGENT, ...this.extra };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.protocol) headers["MCP-Protocol-Version"] = this.protocol;
    try {
      const res = await fetch(this.url, { method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
      return { status: res.status, headers: res.headers, body: await res.text() };
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      throw new TransportError(err.name === "TimeoutError" ? "timeout" : `${err.name}: ${err.cause?.code ?? err.message}`);
    }
  }

  /** One refresh and one retry on a 401. */
  async send(payload: Json, timeoutMs: number): Promise<Sent> {
    const token = await auth.getToken(this.target, { endpoint: this.name });
    let res = await this.post(payload, token, timeoutMs);
    if (res.status === 401 && token && this.target.policy.authMethod === "oauth") {
      const fresh = await auth.getToken(this.target, { rejected: token, endpoint: this.name });
      if (fresh !== token) res = await this.post(payload, fresh, timeoutMs);
    }
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    let messages: Json[] = [];
    try {
      if (res.status === 200) messages = parseMessages(res.headers.get("content-type") ?? "", res.body);
    } catch (e) {
      throw new TransportError(`the response body is not JSON-RPC: ${(e as Error).message}`);
    }
    return { status: res.status, messages, bytes: Buffer.byteLength(res.body) };
  }

  async close(): Promise<void> {}
}

class StdioTransport implements Transport {
  protocol: string | null = null;
  private proc: ChildProcessWithoutNullStreams;
  private waiting = new Map<number | string, { resolve: (s: Sent) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private ended: string | null = null;

  constructor(endpoint: Endpoint) {
    const env: Record<string, string> = {};
    for (const k of ["PATH", "HOME", "LANG", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
    for (const [name, value] of Object.entries(endpoint.env ?? {})) env[name] = value.startsWith("$env:") ? (process.env[value.slice(5)] ?? "") : value;
    const [cmd, ...args] = endpoint.command!;
    this.proc = spawn(cmd!, args, { cwd: ROOT, env, stdio: ["pipe", "pipe", "ignore"] }) as unknown as ChildProcessWithoutNullStreams;
    this.proc.on("error", (e) => this.fail(`cannot start ${cmd}: ${e.message}`));
    this.proc.on("exit", (code) => this.fail(`the server process ended (exit code ${code})`));
    this.proc.stdin.on("error", () => {});
    readline.createInterface({ input: this.proc.stdout }).on("line", (line) => this.onLine(line));
  }

  private fail(why: string): void {
    this.ended ??= why;
    for (const w of this.waiting.values()) {
      clearTimeout(w.timer);
      w.reject(new TransportError(why));
    }
    this.waiting.clear();
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let message: Json;
    try {
      message = JSON.parse(line);
    } catch {
      this.fail("the server wrote a line to stdout that is not JSON");
      return;
    }
    if (message.method !== undefined && message.id !== undefined) {
      // a request to the client; this client offers no capability
      this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const w = this.waiting.get(message.id);
    if (!w) return;
    clearTimeout(w.timer);
    this.waiting.delete(message.id);
    w.resolve({ status: null, messages: [message], bytes: Buffer.byteLength(line) });
  }

  private write(message: Json): void {
    if (this.ended) throw new TransportError(this.ended);
    this.proc.stdin.write(JSON.stringify(message) + "\n");
  }

  send(payload: Json, timeoutMs: number): Promise<Sent> {
    if (payload.id === undefined) {
      this.write(payload);
      return Promise.resolve({ status: null, messages: [], bytes: 0 });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(payload.id);
        reject(new TransportError("timeout"));
      }, timeoutMs);
      this.waiting.set(payload.id, { resolve, reject, timer });
      try {
        this.write(payload);
      } catch (e) {
        clearTimeout(timer);
        this.waiting.delete(payload.id);
        reject(e as Error);
      }
    });
  }

  async close(): Promise<void> {
    if (this.ended) return;
    this.ended = "closed";
    this.proc.stdin.end();
    const gone = new Promise<void>((r) => this.proc.once("exit", () => r()));
    await Promise.race([gone, sleep(3000).then(() => void this.proc.kill())]);
  }
}

export class Session {
  target: Target;
  policy: Policy;
  endpointName: string;
  endpoint: Endpoint;
  init: Json = null;
  calls = 0;
  sessionId: string | null = null;
  private transport: Transport | null = null;
  private nextId = 0;
  private listed: Tool[] | null = null;
  private lastCall = 0;

  constructor(target: Target, endpoint = "main") {
    this.target = target;
    this.policy = target.policy;
    this.endpointName = endpoint;
    this.endpoint = this.policy.endpoint(endpoint);
  }

  /** Open a session, run fn, and close the session whatever happens. */
  static async use<T>(target: Target, endpoint: string, fn: (s: Session) => Promise<T>): Promise<T> {
    const s = new Session(target, endpoint);
    await s.open();
    try {
      return await fn(s);
    } finally {
      await s.close();
    }
  }

  /** What to check in the policy when the server refuses the credentials: said per auth method, never with a value. */
  private refusedHint(reply: Reply): string {
    if (reply.httpStatus !== 401 && reply.httpStatus !== 403) return "";
    const headers = Object.keys(this.endpoint.headers_env ?? {});
    const sent = headers.length ? ` The header${headers.length === 1 ? "" : "s"} ${headers.join(", ")} from endpoints.${this.endpointName}.headers_env ${headers.length === 1 ? "was" : "were"} sent.` : "";
    const m = this.policy.authMethod;
    if (m === "bearer") return `. The server refused the bearer token in ${this.policy.tokenEnv}: check that it is current.${sent}`;
    if (m === "oauth") return `. The server refused the login: run ./mcp-examiner auth ${this.target.id} login.${sent}`;
    return `. The server wants credentials and the policy has auth.method none${headers.length ? "" : " and no headers_env"}: set auth.method to bearer with auth.token_env, or name a header in endpoints.${this.endpointName}.headers_env.${sent}`;
  }

  async open(): Promise<this> {
    this.transport = this.endpoint.transport === "stdio" ? new StdioTransport(this.endpoint) : new HttpTransport(this.target, this.endpoint, this.endpointName);
    const reply = await this.request("initialize", { protocolVersion: this.policy.protocolVersion ?? PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
    if (!resultOf(reply)) {
      await this.close();
      throw new TransportError(`initialize failed: ${describe(reply)}${this.refusedHint(reply)}`);
    }
    this.init = resultOf(reply);
    this.transport.protocol = this.init.protocolVersion ?? null;
    this.sessionId = this.transport.sessionId ?? null;
    try {
      await this.transport.send({ jsonrpc: "2.0", method: "notifications/initialized" }, this.policy.timeoutMs);
    } catch { /* a server that drops the notification still answers requests */ }
    return this;
  }

  async close(): Promise<void> {
    await this.transport?.close();
    this.transport = null;
  }

  private async gate(method: string, params: Json): Promise<void> {
    if (SAFE_METHODS.has(method) || method === UNKNOWN_METHOD) return;
    if (method !== "tools/call") throw new PolicyDenied(`${method} is not a method this examiner sends`);
    const name = params?.name;
    if (name === UNKNOWN_TOOL) {
      if (this.policy.callMode === "none") throw new PolicyDenied("calls.mode is none");
    } else {
      const entry = (await this.tools()).find((t) => t.name === name);
      if (!entry) throw new PolicyDenied(`${name} is not in the server's tool list`);
      const [allowed, why] = this.policy.decideCall(entry, params?.arguments);
      if (!allowed) throw new PolicyDenied(`${name}: ${why}`);
    }
    if (this.calls >= this.policy.maxCalls) throw new PolicyDenied(`calls.max_calls (${this.policy.maxCalls}) reached for this session`);
    const wait = this.lastCall + this.policy.minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.calls++;
    this.lastCall = Date.now();
  }

  /** Send one request. A JSON-RPC error or a transport failure is a Reply, not an exception; a policy refusal throws. */
  async request(method: string, params?: Json, timeoutMs?: number): Promise<Reply> {
    await this.gate(method, params);
    if (!this.transport) throw new TransportError("the session is not open");
    const id = ++this.nextId;
    const payload: Json = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    const t0 = performance.now();
    const secs = () => Math.round(performance.now() - t0) / 1000;
    try {
      const sent = await this.transport.send(payload, timeoutMs ?? this.policy.timeoutMs);
      return { message: sent.messages.find((m) => m?.id === id) ?? null, httpStatus: sent.status, bytes: sent.bytes, seconds: secs(), error: null };
    } catch (e) {
      if (e instanceof TransportError) return { message: null, httpStatus: null, bytes: 0, seconds: secs(), error: e.message };
      throw e;
    }
  }

  /** Every item of a paginated list method, the page count, and the failing Reply if one failed. */
  async listAll(method: string, key: string): Promise<{ items: Json[]; pages: number; failed: Reply | null }> {
    const items: Json[] = [];
    let cursor: string | undefined;
    for (let pages = 0; ; ) {
      const reply = await this.request(method, cursor ? { cursor } : {});
      const result = resultOf(reply);
      if (!result) return { items, pages, failed: reply };
      items.push(...(Array.isArray(result[key]) ? result[key] : []));
      pages++;
      cursor = result.nextCursor;
      if (!cursor || pages >= 200) return { items, pages, failed: null };
    }
  }

  async tools(refresh = false): Promise<Tool[]> {
    if (!this.listed || refresh) {
      const { items, failed } = await this.listAll("tools/list", "tools");
      if (failed) throw new TransportError(`tools/list failed: ${describe(failed)}`);
      this.listed = items as Tool[];
    }
    return this.listed;
  }

  /** tools/call through the gate. Retries a listed tool that is briefly "not found", and HTTP 502 to 504. */
  async callTool(name: string, args: Json, opts: { timeoutMs?: number; retries?: number; waitMs?: number } = {}): Promise<Reply> {
    const retries = opts.retries ?? 2;
    for (let attempt = 1; ; attempt++) {
      const reply = await this.request("tools/call", { name, arguments: args }, opts.timeoutMs);
      const err = errorOf(reply);
      const gone = err !== null && /not found/i.test(String(err.message ?? "")) && name !== UNKNOWN_TOOL;
      if (!(gone || TRANSIENT_HTTP.includes(reply.httpStatus ?? 0)) || attempt > retries) {
        reply.attempts = attempt;
        return reply;
      }
      await sleep(opts.waitMs ?? 5000);
    }
  }
}

export function resultOf(reply: Reply): Json | null {
  return isObject(reply.message) && isObject(reply.message.result) ? reply.message.result : null;
}

export function errorOf(reply: Reply): Json | null {
  return isObject(reply.message) && isObject(reply.message.error) ? reply.message.error : null;
}

/** A short, content-free account of a Reply that is not a result. */
export function describe(reply: Reply): string {
  if (reply.error) return reply.error;
  const err = errorOf(reply);
  if (err) return `JSON-RPC error ${err.code}: ${String(err.message).slice(0, 200)}`;
  if (reply.httpStatus !== null && reply.httpStatus !== 200) return `HTTP ${reply.httpStatus}`;
  return "no response message";
}

/** The tool's own data: structuredContent if sent, else the first text item parsed as JSON, else the text. */
export function payloadOf(result: Json): Json {
  if (!isObject(result)) return null;
  if (result.structuredContent !== null && typeof result.structuredContent === "object") return result.structuredContent;
  for (const item of Array.isArray(result.content) ? result.content : []) {
    if (isObject(item) && item.type === "text") {
      try {
        return JSON.parse(item.text);
      } catch {
        return item.text;
      }
    }
  }
  return null;
}

/** A failure reported inside a result that is not marked isError. */
export function hiddenError(payload: Json): boolean {
  if (!isObject(payload)) return false;
  if (["error", "failed", "failure"].includes(String(payload.status ?? "").toLowerCase())) return true;
  const err = payload.error;
  const says = (typeof err === "string" && err !== "") || (isObject(err) && Object.keys(err).length > 0) || payload.success === false || payload.ok === false;
  return says && !["result", "data", "items", "results"].some((k) => payload[k]);
}

export function isEmpty(x: Json): boolean {
  return x === null || x === undefined || x === "" || (Array.isArray(x) && !x.length) || (isObject(x) && !Object.keys(x).length);
}

export type Status = "ok" | "empty" | "hidden_error" | "tool_error" | "rpc_error" | "http_error" | "transport_error";

export function classify(reply: Reply): Status {
  if (reply.error) return "transport_error";
  if (reply.httpStatus !== null && reply.httpStatus !== 200) return "http_error";
  if (!reply.message) return "transport_error";
  if (errorOf(reply)) return "rpc_error";
  const result = resultOf(reply) ?? {};
  if (result.isError) return "tool_error";
  if ((Array.isArray(result.content) ? result.content : []).some((c: Json) => isObject(c) && c.type !== "text")) return "ok"; // image, audio or resource content
  const payload = payloadOf(result);
  if (hiddenError(payload)) return "hidden_error";
  return isEmpty(payload) ? "empty" : "ok";
}
