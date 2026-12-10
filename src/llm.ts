/**
 * The model client for the model-assisted stages: an OpenAI-compatible chat completions endpoint, by fetch.
 *
 * Configuration comes from the run, with the target's policy as the default or the limit:
 *     endpoint   MCPE_LLM_BASE_URL, else llm.base_url, else https://openrouter.ai/api/v1.
 *                When the policy sets llm.base_url, nothing else is allowed.
 *     key        the variable named by llm.api_key_env when the policy names one, and only that one;
 *                otherwise MCPE_LLM_API_KEY, else OPENROUTER_API_KEY.
 *     headers    llm.headers, sent with every request; a value "$env:NAME" is read from the environment.
 *     api        MCPE_LLM_API, else llm.api: chat-completions (the default) posts to /chat/completions, responses to /responses.
 *                Some models reason and call tools together only through the second.
 *     params     llm.params, added to every request body; --param name=value on the command line wins.
 *     model      --model, else MCPE_MODEL, else llm.model. There is no built-in default.
 *
 * The target's policy decides what may leave: llm.mode off sends nothing, metadata allows the tool
 * listing and the skills, results also allows tool results. llm.base_url, when set, pins where it
 * may be sent. llm.max_tokens_per_run stops a run that spends more than planned.
 * The key is never logged and never written.
 */
import { isObject, sleep } from "./records.ts";
import type { Json, Policy } from "./target.ts";

const DEFAULT_BASE = "https://openrouter.ai/api/v1";
const RANK = { off: 0, metadata: 1, results: 2 } as const;

export class LlmError extends Error {}

// What this process has used, over every client it made: llm.max_tokens_per_run is a cap on the run,
// and an eval with a judge has two clients.
const RUN = { tokens: 0, cached: 0 };

/** Body fields for this run only, from MCPE_LLM_PARAMS (a JSON object; --param sets it). */
function runParams(): Record<string, Json> {
  const raw = process.env.MCPE_LLM_PARAMS;
  if (!raw) return {};
  try {
    const doc = JSON.parse(raw);
    if (isObject(doc)) return doc;
  } catch {}
  throw new LlmError("MCPE_LLM_PARAMS must be a JSON object");
}

export interface Usage {
  requests: number;
  input: number;
  output: number;
  /** The part of input the endpoint reports as read from its prompt cache; 0 when it reports none. */
  cached: number;
}

/** What a stage asks questions of: a model endpoint (`Llm`), or an agent harness run once per question. */
export interface Asker {
  model: string;
  usage: Usage;
  readonly tokens: number;
  json(system: string, user: string): Promise<Json>;
}

export class Llm {
  model: string;
  base: string;
  usage: Usage = { requests: 0, input: 0, output: 0, cached: 0 };
  private key: string;
  private headers: Record<string, string> = {};
  private api: "chat-completions" | "responses";
  /** Extra body fields: the policy's, then the run's. */
  params: Record<string, Json> = {};
  private budget: number;

  /** need: the least llm.mode this stage requires. Throws before anything is sent when the policy does not allow it. */
  constructor(policy: Policy, need: "metadata" | "results", model?: string) {
    if (RANK[policy.llmMode] < RANK[need]) {
      throw new LlmError(`the policy's llm.mode is "${policy.llmMode}"; this stage sends ${need === "results" ? "tool results" : "the tool listing"} to a model and needs "${need}"`);
    }
    this.base = (process.env.MCPE_LLM_BASE_URL ?? policy.llmBaseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
    if (policy.llmBaseUrl && policy.llmBaseUrl.replace(/\/+$/, "") !== this.base) throw new LlmError(`the policy pins llm.base_url to ${policy.llmBaseUrl}; MCPE_LLM_BASE_URL points elsewhere`);
    // A policy that names its key variable gets that key or none: another provider's key is never sent to its endpoint.
    this.key = (policy.llmKeyEnv ? process.env[policy.llmKeyEnv] ?? "" : process.env.MCPE_LLM_API_KEY ?? process.env.OPENROUTER_API_KEY ?? "").trim();
    if (!this.key) throw new LlmError(policy.llmKeyEnv ? `no API key: the policy's llm.api_key_env names ${policy.llmKeyEnv}, which is not set` : "no API key: set OPENROUTER_API_KEY or MCPE_LLM_API_KEY, or name a variable in the policy's llm.api_key_env");
    this.model = model ?? process.env.MCPE_MODEL ?? policy.llmModel ?? "";
    if (!this.model) throw new LlmError("no model: pass --model, set MCPE_MODEL, or set llm.model in the policy");
    for (const [name, value] of Object.entries(policy.llmHeaders ?? {})) {
      const env = /^\$env:(.+)$/.exec(value)?.[1];
      const v = env ? (process.env[env] ?? "").trim() : value;
      if (!v) throw new LlmError(`the policy's llm.headers.${name} names the environment variable ${env}, which is not set`);
      this.headers[name] = v;
    }
    this.params = { ...(policy.llmParams ?? {}), ...runParams() };
    const api = process.env.MCPE_LLM_API ?? policy.llmApi ?? "chat-completions";
    if (api !== "chat-completions" && api !== "responses") throw new LlmError(`MCPE_LLM_API is chat-completions or responses; got ${api}`);
    this.api = api;
    this.budget = policy.llmMaxTokens;
  }

  get tokens(): number {
    return this.usage.input + this.usage.output;
  }

  /** What counts against llm.max_tokens_per_run: input read from the endpoint's cache counts a tenth. */
  get spent(): number {
    return Math.round(RUN.tokens - 0.9 * RUN.cached);
  }

  /**
   * The request for the Responses API, from a chat-shaped one. An assistant turn is sent back as the items the
   * endpoint returned for it (raw_items), reasoning included, which is what lets a reasoning model continue.
   * Nothing is stored at the endpoint: the reasoning travels encrypted in the request.
   */
  private responsesBody(body: { messages: Json[]; tools?: Json[]; response_format?: Json; max_tokens?: number }): Json {
    const input: Json[] = [];
    for (const m of body.messages) {
      // The system text stays an input message: the endpoint looks there, not in instructions, for the word a JSON answer needs.
      if (m.role === "tool") input.push({ type: "function_call_output", call_id: m.tool_call_id, output: String(m.content ?? "") });
      else if (m.role === "assistant" && Array.isArray(m.raw_items)) input.push(...m.raw_items);
      else if (m.role === "assistant") {
        if (m.content) input.push({ role: "assistant", content: String(m.content) });
        for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) input.push({ type: "function_call", call_id: c.id, name: c.function?.name, arguments: c.function?.arguments ?? "{}" });
      } else input.push({ role: m.role, content: String(m.content ?? "") });
    }
    return {
      ...this.params, model: this.model, input, store: false, include: ["reasoning.encrypted_content"],
      ...(body.tools?.length ? { tools: body.tools.map((t) => ({ type: "function", name: t.function.name, description: t.function.description, parameters: t.function.parameters })) } : {}),
      ...(body.response_format ? { text: { format: body.response_format } } : {}),
      ...(body.max_tokens ? { max_output_tokens: body.max_tokens } : {}),
    };
  }

  /** A Responses API answer as the chat-shaped assistant message the stages read. */
  private fromResponses(doc: Json): Json {
    const items: Json[] = Array.isArray(doc.output) ? doc.output : [];
    const text = items.filter((i) => i.type === "message").flatMap((i) => (Array.isArray(i.content) ? i.content : [])).filter((c: Json) => c.type === "output_text").map((c: Json) => String(c.text ?? "")).join("");
    const calls = items.filter((i) => i.type === "function_call").map((i) => ({ id: i.call_id, type: "function", function: { name: i.name, arguments: i.arguments ?? "{}" } }));
    if (!items.length) throw new LlmError("the model endpoint returned no output");
    return { role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}), raw_items: items, finish_reason: doc.incomplete_details?.reason ?? doc.status ?? null };
  }

  /** One completion. Returns the assistant message, chat-shaped whatever the wire format. Retries 429 and 5xx twice. */
  async chat(body: { messages: Json[]; tools?: Json[]; response_format?: Json; max_tokens?: number }): Promise<Json> {
    if (this.spent >= this.budget) throw new LlmError(`llm.max_tokens_per_run (${this.budget}) is spent: ${RUN.tokens} tokens used${RUN.cached ? `, ${RUN.cached} of them from the cache` : ""}`);
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        const responses = this.api === "responses";
        // raw_items is this client's own field; a chat completions endpoint never sees it.
        const sent = responses ? this.responsesBody(body) : { ...this.params, model: this.model, ...body, messages: body.messages.map((m) => (m.raw_items === undefined ? m : { ...m, raw_items: undefined })) };
        res = await fetch(`${this.base}/${responses ? "responses" : "chat/completions"}`, {
          method: "POST",
          headers: { "X-Title": "mcp-examiner", ...this.headers, Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
          body: JSON.stringify(sent),
          signal: AbortSignal.timeout(300_000),
        });
      } catch (e) {
        if (attempt < 2) {
          await sleep(2000 * (attempt + 1));
          continue;
        }
        throw new LlmError(`cannot reach the model endpoint: ${(e as Error).message}`);
      }
      const text = await res.text();
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await sleep(Number(res.headers.get("retry-after") ?? 0) * 1000 || 3000 * (attempt + 1));
        continue;
      }
      let doc: Json;
      try {
        doc = JSON.parse(text);
      } catch {
        throw new LlmError(`the model endpoint answered HTTP ${res.status} with a body that is not JSON`);
      }
      if (!res.ok || doc.error) throw new LlmError(`the model endpoint answered HTTP ${res.status}: ${String(doc.error?.message ?? doc.error ?? "").slice(0, 300)}`);
      const before = { tokens: this.tokens, cached: this.usage.cached };
      this.usage.requests++;
      this.usage.input += Number(doc.usage?.prompt_tokens ?? doc.usage?.input_tokens ?? 0);
      this.usage.output += Number(doc.usage?.completion_tokens ?? doc.usage?.output_tokens ?? 0);
      this.usage.cached += Number(doc.usage?.prompt_tokens_details?.cached_tokens ?? doc.usage?.input_tokens_details?.cached_tokens ?? doc.usage?.cache_read_input_tokens ?? 0);
      RUN.tokens += this.tokens - before.tokens;
      RUN.cached += this.usage.cached - before.cached;
      const message = this.api === "responses" ? this.fromResponses(doc) : doc.choices?.[0]?.message;
      if (!isObject(message)) throw new LlmError("the model endpoint returned no message");
      if (this.api !== "responses") message.finish_reason = doc.choices[0].finish_reason ?? null;
      message.served_by = doc.model ?? this.model;
      return message;
    }
  }

  /** A completion whose answer is one JSON object. */
  async json(system: string, user: string): Promise<Json> {
    const message = await this.chat({ messages: [{ role: "system", content: system }, { role: "user", content: user }], response_format: { type: "json_object" } });
    return parseJson(String(message.content ?? ""));
  }
}

/** The first JSON object in a text: models wrap JSON in prose or a code fence often enough. */
export function parseJson(text: string): Json {
  try {
    return JSON.parse(text);
  } catch { /* fall through to the lenient read */ }
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch { /* reported below */ }
  }
  throw new LlmError("the model's answer is not a JSON object");
}

/** A rough token count for an estimate: characters divided by four. */
export function estimateTokens(x: Json): number {
  return Math.ceil((typeof x === "string" ? x : JSON.stringify(x)).length / 4);
}
