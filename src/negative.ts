/**
 * Negative testing: one mistake at a time on a call that answered, and how the server answers it.
 *
 * The baseline of a tool is the arguments of its smoke record. Each case changes one thing: a
 * required parameter left out, a wrong type, a made-up identifier, a value outside an enum, a date
 * in another form, an unknown parameter, a parameter name in the other casing. A mistake never
 * turns a call into another tool's call, and every call passes the policy gate.
 *
 * Outcomes:
 *     rejected_named    refused, and the message names the parameter or the rule: an agent can act on it
 *     rejected_other    refused, and the message names another parameter
 *     rejected_vague    refused without saying what was wrong
 *     accepted_empty    answered as a success with nothing in it
 *     accepted          answered as a success with data
 *     no_answer         transport or HTTP failure
 * `channel` says how a refusal travelled: protocol (a JSON-RPC error), tool (a result with isError)
 * or payload (an error inside a result that is not marked).
 *
 * No result is saved, only the outcome and, unless the policy stores shapes only, a scrubbed
 * message. Tools whose smoke arguments were redacted are left out: there is no baseline to start from.
 */
import path from "node:path";
import { PolicyDenied, Session, classify, errorOf, isEmpty, payloadOf, resultOf } from "./client.ts";
import type { Reply } from "./client.ts";
import { appendJsonl, finding, isObject, readJsonl, scrub, walk, writeJson } from "./records.ts";
import type { Finding } from "./records.ts";
import * as js from "./schema.ts";
import * as smoke from "./smoke.ts";
import { TODAY } from "./target.ts";
import type { Json, Target, Tool } from "./target.ts";

const ID_NAME = /(^|_)(id|ids|key|uuid|guid|ref)$|Ids?$/i;
const DATE = /^\d{4}-\d{2}-\d{2}(T.*)?$/;
const COUNT = /limit|max|top|page_?size|per_?page|count$|^size$|^first$/i;
const HINT: Record<string, RegExp> = {
  date: /date|format|iso|yyyy|time/i,
  id: /\bid\b|not found|unknown|recogni|does not exist|no such|invalid/i,
  enum: /one of|allowed|valid|must be|expected|enum/i,
  type: /type|must be|expected|should be|required|missing/i,
  limit: /limit|minimum|maximum|at least|between|positive|greater|less/i,
  extra: /additional propert|unexpected|unknown (param|argument|field|propert|key)|unrecogni|not (allowed|permitted)|extra (param|argument|field|propert|input)/i,
};
export const REFUSED = ["rejected_named", "rejected_other", "rejected_vague"];

type Case = { kind: string; family: string; parameter: string; args: Record<string, Json> };

function otherCase(name: string): string | null {
  if (name.includes("_")) return name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  const snake = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  return snake !== name ? snake : null;
}

/** One change per case. */
export function mistakes(schema: Json, args: Record<string, Json>): Case[] {
  const [props, required] = js.properties(schema);
  const out: Case[] = [];
  const put = (kind: string, family: string, k: string, v: Json) => out.push({ kind, family, parameter: k, args: { ...args, [k]: v } });
  for (const r of required) {
    if (r in args) out.push({ kind: "required parameter left out", family: "type", parameter: r, args: Object.fromEntries(Object.entries(args).filter(([k]) => k !== r)) });
  }
  for (const [k, v] of Object.entries(args)) {
    const idish = ID_NAME.test(k);
    const en = js.enumOf(props[k] ?? {}, schema).filter((e) => typeof e === "string");
    if (typeof v === "boolean") put("text where a boolean is wanted", "type", k, "true");
    else if (typeof v === "number") {
      put("number sent as text", "type", k, String(v));
      if (COUNT.test(k)) {
        put("zero where a count is wanted", "limit", k, 0);
        put("negative count", "limit", k, -1);
      }
    } else if (Array.isArray(v)) {
      put("one value where a list is wanted", "type", k, v.length ? v[0] : "x");
      if (required.includes(k)) put("empty list", "type", k, []);
      if (idish && v.length && v.every((x) => typeof x === "string")) put("made-up identifier", "id", k, ["zzzzzz-no-such-id"]);
      if (en.length && typeof v[0] === "string") put("value outside the enum", "enum", k, ["zzz"]);
    } else if (isObject(v)) put("text where an object is wanted", "type", k, "x");
    else if (typeof v === "string") {
      if (DATE.test(v)) {
        put("date in another form", "date", k, v.includes("T") ? v.slice(0, 10) : `${v}T00:00:00Z`);
        put("relative date", "date", k, "-30d");
        put("text that is not a date", "date", k, "yesterday");
      } else if (en.length) {
        const alt = v.toUpperCase() !== v ? v.toUpperCase() : v.toLowerCase();
        if (alt !== v) put("enum value in another case", "enum", k, alt);
        put("value outside the enum", "enum", k, "zzz");
      } else if (idish || /^([0-9a-f-]{36}|\w+:[\w.:-]+)$/.test(v)) {
        put("made-up identifier", "id", k, "zzzzzz-no-such-id");
        put("display name where an identifier is wanted", "id", k, "Example Name");
        if (v.includes(":")) put("identifier without its prefix", "id", k, v.slice(v.indexOf(":") + 1));
      } else if (required.includes(k)) put("empty text", "type", k, "");
    }
  }
  for (const k of Object.keys(args).slice(0, 2)) put("null", "type", k, null);
  out.push({ kind: "unknown extra parameter", family: "extra", parameter: "unexpected_parameter", args: { ...args, unexpected_parameter: 1 } });
  for (const k of Object.keys(args)) {
    const alt = otherCase(k);
    if (alt && !(alt in props)) {
      out.push({ kind: "parameter name in the other casing", family: "type", parameter: k, args: Object.fromEntries(Object.entries(args).map(([x, y]) => [x === k ? alt : x, y])) });
      break;
    }
  }
  return out;
}

/** At most two cases of a kind, so one long parameter list does not crowd out the other kinds. */
function pick(cases: Case[], limit: number): Case[] {
  const seen = new Map<string, number>();
  return cases.filter((c) => {
    seen.set(c.kind, (seen.get(c.kind) ?? 0) + 1);
    return seen.get(c.kind)! <= 2;
  }).slice(0, limit);
}

/** A success with nothing in it: no list with items, no positive number, and small. */
export function hollow(payload: Json): boolean {
  if (isEmpty(payload)) return true;
  if (typeof payload !== "object") return false;
  const dicts = [...walk(payload)];
  const lists: Json[][] = Array.isArray(payload) ? [payload] : dicts.flatMap((d) => Object.values(d).filter(Array.isArray));
  const positive = dicts.some((d) => Object.values(d).some((v) => typeof v === "number" && v > 0));
  return !lists.some((l) => l.length) && !positive && JSON.stringify(payload).length < 600;
}

const squash = (s: unknown): string => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");

export function judge(reply: Reply, family: string, param: string, others: string[]): { outcome: string; channel: string | null; message: string } {
  const status = classify(reply);
  if (status === "transport_error" || status === "http_error") return { outcome: "no_answer", channel: null, message: status };
  let text: string, channel: string;
  if (status === "rpc_error") {
    text = String(errorOf(reply)!.message ?? "");
    channel = "protocol";
  } else if (status === "tool_error" || status === "hidden_error") {
    const payload = payloadOf(resultOf(reply));
    text = typeof payload === "string" ? payload : JSON.stringify(payload);
    channel = status === "tool_error" ? "tool" : "payload";
  } else {
    return { outcome: hollow(payloadOf(resultOf(reply))) ? "accepted_empty" : "accepted", channel: null, message: "" };
  }
  const message = scrub(text);
  const sq = squash(text);
  if ((param !== "(none)" && sq.includes(squash(param))) || HINT[family]?.test(text)) return { outcome: "rejected_named", channel, message };
  if (others.some((o) => squash(o).length > 3 && sq.includes(squash(o)))) return { outcome: "rejected_other", channel, message };
  return { outcome: "rejected_vague", channel, message };
}

export async function run(target: Target, opts: { endpoint?: string; date?: string; only?: string; limit?: number; log?: (l: string) => void } = {}): Promise<{ cases: Json[]; skipped: Json[] }> {
  const endpoint = opts.endpoint ?? "main";
  const date = opts.date ?? TODAY;
  const log = opts.log ?? console.log;
  const dir = target.dataDir(date, ["negative", endpoint]);
  const file = path.join(dir, "cases.jsonl");
  const done = new Set(readJsonl(file).map((c) => `${c.tool}\t${c.kind}\t${c.parameter}`));
  const keepMessage = target.policy.storeResults !== "shape";
  const skipped: Json[] = [];
  const base = smoke.baselines(target, endpoint, date);
  await Session.use(target, endpoint, async (s) => {
    for (const tool of [...(await s.tools())].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = tool.name;
      if (opts.only && !name.includes(opts.only)) continue;
      const rec = base.get(name);
      const why = !target.policy.decide(tool)[0] ? "the policy does not allow calling it"
        : rec?.arguments_redacted ? "its smoke arguments are redacted"
        : !(rec?.status === "ok" && isObject(rec.arguments)) ? `no answering smoke call (${rec?.status ?? "none"})` : null;
      if (why) {
        skipped.push({ tool: name, why });
        continue;
      }
      const schema = tool.inputSchema ?? {};
      const todo = pick(mistakes(schema, rec.arguments), opts.limit ?? 12).filter((c) => !done.has(`${name}\t${c.kind}\t${c.parameter}`));
      if (!todo.length) continue;
      try {
        const correct = judge(await s.callTool(name, rec.arguments), "", "(none)", []);
        if (correct.outcome !== "accepted") {
          skipped.push({ tool: name, why: `the correct call did not answer with data today (${correct.outcome})` });
          continue;
        }
        const tally: Record<string, number> = {};
        for (const c of todo) {
          // A mistake in the argument that selects an operation of a dispatch tool is one the gate must not send.
          if (!target.policy.decideCall(tool, c.args)[0]) continue;
          const reply = await s.callTool(name, c.args, { retries: 0 });
          const j = judge(reply, c.family, c.parameter, Object.keys(js.properties(schema)[0]).filter((k) => k !== c.parameter));
          tally[j.outcome] = (tally[j.outcome] ?? 0) + 1;
          appendJsonl(file, { tool: name, kind: c.kind, family: c.family, parameter: c.parameter, allowed_by_schema: js.validate(c.args, schema).length === 0, outcome: j.outcome, channel: j.channel, seconds: reply.seconds, bytes: reply.bytes, message: keepMessage ? j.message : null });
        }
        log(`${String(todo.length).padStart(3)} mistakes  ${name.padEnd(44)} ${Object.entries(tally).sort().map(([k, v]) => `${k} ${v}`).join(", ")}`);
      } catch (e) {
        if (!(e instanceof PolicyDenied)) throw e;
        skipped.push({ tool: name, why: e.message });
      }
    }
  });
  writeJson(path.join(dir, "skipped.json"), skipped);
  return { cases: readJsonl(file), skipped };
}

const CLASSES: Record<string, [string, string]> = {
  accepted: ["invalid-input-accepted", "Wrong calls of these kinds were answered with data, as if correct, although the tool's schema forbids them."],
  accepted_empty: ["invalid-input-empty-success", "Wrong calls of these kinds were answered with an empty success. An agent reads that as 'nothing exists'."],
  rejected_vague: ["error-not-actionable", "Wrong calls of these kinds were refused with a message that names neither the parameter nor the rule."],
  rejected_other: ["error-names-wrong-parameter", "Wrong calls of these kinds were refused with a message about another parameter."],
};

const PERMITTED: [string, string] = ["schema-permits-mistake", "Wrong calls of these kinds were answered as if correct, and the tool's schema allows them. The server did what its schema says."];

/**
 * Whether the tool's own schema allows a wrong call. The run records it; for a record from before that,
 * it is worked out from the kind of mistake where the schema alone decides, and taken as forbidden otherwise.
 */
function allowedBySchema(c: Json, schema: Json | undefined): boolean {
  if (typeof c.allowed_by_schema === "boolean") return c.allowed_by_schema;
  if (!schema) return false;
  const [props, required] = js.properties(schema);
  const open = js.resolve(schema, schema).additionalProperties !== false;
  if (c.kind === "unknown extra parameter") return open;
  if (c.kind === "parameter name in the other casing") return open && !required.includes(c.parameter);
  if (c.kind === "empty text") return c.parameter in props && js.validate("", props[c.parameter], schema).length === 0;
  return false;
}

/**
 * One finding per tool and failure class, not per case. A wrong call that was answered is the server's
 * fault only when the schema forbids it; when the schema allows it, the finding is about the schema.
 */
export function findings(cases: Json[], tools: Tool[] = []): Finding[] {
  const schemas = new Map(tools.map((t) => [t.name, t.inputSchema]));
  const by = new Map<string, Set<string>>();
  for (const c of cases) {
    if (!CLASSES[c.outcome]) continue;
    // An empty success misleads whatever the schema says, so only an answer with data is excused by an open schema.
    const key = `${c.tool}\t${c.outcome === "accepted" && allowedBySchema(c, schemas.get(c.tool)) ? "permitted" : c.outcome}`;
    by.set(key, (by.get(key) ?? new Set()).add(c.kind));
  }
  return [...by.entries()].sort().map(([key, kinds]) => {
    const [tool, outcome] = key.split("\t") as [string, string];
    return outcome === "permitted" ? finding(PERMITTED[0], "note", "dynamic", PERMITTED[1], tool, [...kinds].sort()) : finding(CLASSES[outcome]![0], "warning", "dynamic", CLASSES[outcome]![1], tool, [...kinds].sort());
  });
}
