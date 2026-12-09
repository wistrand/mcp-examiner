/**
 * Smoke test: one valid call to every tool the policy allows, and a contract check of what comes back.
 *
 * Arguments come from the target's fixtures (skills/<name>/fixtures.json) when there are any for the
 * tool, else they are synthesized from the input schema: examples, defaults, enum members, then
 * guesses. A fixture can save values from its result by JSON Pointer, and a later fixture can use
 * them as ${name}.
 *
 * One record per tool under out/<target>/data/<date>/smoke/<endpoint>/. What a record holds of the
 * result is the policy's data.store_results: the full result, a redacted one, or its shape only.
 * The shape (key paths and types) is always kept, so later stages and the report need no content.
 */
import fs from "node:fs";
import path from "node:path";
import { PolicyDenied, Session, classify, describe, payloadOf, resultOf } from "./client.ts";
import { appendJsonl, finding, isObject, now, readJson, redact, redactResult, scrub, shape, writeJson } from "./records.ts";
import type { Finding } from "./records.ts";
import * as js from "./schema.ts";
import { TODAY, safeName } from "./target.ts";
import type { Fixture, Json, Target, Tool } from "./target.ts";

const ANSWERED = ["ok", "empty"];
type Log = (line: string) => void;

/** ${today} and ${today-30d}: the local date, or that many days before it, as YYYY-MM-DD. */
function builtin(name: string): string | null {
  const m = /^today(?:-(\d+)d)?$/.exec(name);
  return m ? new Date(Date.now() - Number(m[1] ?? 0) * 86_400_000).toLocaleDateString("sv-SE") : null;
}

/** Replace ${name} with a saved value. A string that is exactly one reference takes the value's type. */
export function substitute(value: Json, saved: Record<string, Json>): Json {
  if (Array.isArray(value)) return value.map((v) => substitute(v, saved));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, saved)]));
  if (typeof value !== "string") return value;
  const get = (name: string): Json => {
    if (name in saved) return saved[name];
    const made = builtin(name);
    if (made === null) throw new MissingValue(name);
    return made;
  };
  const whole = /^\$\{([A-Za-z0-9_-]+)\}$/.exec(value);
  return whole ? get(whole[1]!) : value.replace(/\$\{([A-Za-z0-9_-]+)\}/g, (_, name) => String(get(name)));
}

class MissingValue extends Error {}

/** Fixtures in file order, then the tools without one, fewest required parameters first. */
export function plan(target: Target, tools: Tool[]): { steps: [Tool, Fixture | null][]; problems: string[] } {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const steps: [Tool, Fixture | null][] = [];
  const problems: string[] = [];
  const covered = new Set<string>();
  for (const fx of target.fixtures()) {
    const tool = byName.get(fx.tool);
    if (!tool) {
      problems.push(`fixture for "${fx.tool}" (skill ${fx.skill}): the server lists no such tool`);
      continue;
    }
    steps.push([tool, fx]);
    covered.add(fx.tool);
  }
  const required = (t: Tool) => js.properties(t.inputSchema ?? {})[1].length;
  const rest = tools.filter((t) => !covered.has(t.name)).sort((a, b) => required(a) - required(b) || (a.name < b.name ? -1 : 1));
  return { steps: [...steps, ...rest.map((t): [Tool, null] => [t, null])], problems };
}

/** How the result stands against the tool's outputSchema. */
function contract(tool: Tool, result: Json): Json {
  if (!isObject(tool.outputSchema)) return { declared: false };
  if (result.isError) return { declared: true, checked: false };
  if (!("structuredContent" in result)) return { declared: true, checked: true, violations: [["/", "outputSchema is declared and the result has no structuredContent"]] };
  return { declared: true, checked: true, violations: js.validate(result.structuredContent, tool.outputSchema) };
}

export async function run(target: Target, opts: { endpoint?: string; date?: string; only?: string; retry?: boolean; force?: boolean; log?: Log } = {}): Promise<Json[]> {
  const endpoint = opts.endpoint ?? "main";
  const log = opts.log ?? console.log;
  const outdir = target.dataDir(opts.date ?? TODAY, ["smoke", endpoint]);
  const saved: Record<string, Json> = {};
  const rows: Json[] = [];
  await Session.use(target, endpoint, async (s) => {
    const { steps, problems } = plan(target, await s.tools());
    for (const p of problems) log(`warning: ${p}`);
    // Saved values live only in memory: under store_results "shape" they must not reach disk. When a
    // fixture needs a value whose provider was kept from an earlier run, the provider is called again.
    const replayed = new Set<Fixture>();
    const fill = async (fx: Fixture, upTo: number): Promise<Record<string, Json>> => {
      for (;;) {
        try {
          return substitute(fx.arguments ?? {}, saved);
        } catch (e) {
          if (!(e instanceof MissingValue)) throw e;
          const provider = steps.slice(0, upTo).find(([, f]) => f && !replayed.has(f) && e.message in (f.save ?? {}));
          if (!provider) throw e;
          const [ptool, pfx] = provider as [Tool, Fixture];
          replayed.add(pfx);
          const reply = await s.callTool(ptool.name, await fill(pfx, steps.indexOf(provider)));
          if (!ANSWERED.includes(classify(reply))) throw e;
          keep(pfx, payloadOf(resultOf(reply) ?? {}));
        }
      }
    };
    const keep = (fx: Fixture, payload: Json): string[] => {
      const missed: string[] = [];
      for (const [key, ptr] of Object.entries(fx.save ?? {})) {
        // A list of pointers is tried in order: endpoints of one target can shape the same answer differently.
        let found = false;
        for (const one of Array.isArray(ptr) ? ptr : [ptr]) {
          try {
            saved[key] = js.pointer(payload, one);
            found = true;
            break;
          } catch { /* try the next pointer */ }
        }
        if (!found) missed.push(key);
      }
      return missed;
    };
    for (const [i, [tool, fx]] of steps.entries()) {
      const name = tool.name;
      const file = path.join(outdir, `${safeName(name)}${fx?.id ? `.${safeName(fx.id)}` : ""}.json`);
      const old = readJson(file);
      const label = `[${String(i + 1).padStart(3)}/${steps.length}]`;
      if (opts.only && !name.includes(opts.only)) {
        if (old) rows.push(old);
        continue;
      }
      const [allowed, why] = target.policy.decide(tool);
      let shown = "";
      const rec: Json = { tool: name, endpoint, called_at: now(), gate: why };
      if (!allowed) {
        Object.assign(rec, { status: "not_called", note: why });
      } else if (old && !opts.force && (old.status === "ok" || (!["skipped", "not_called"].includes(old.status) && !opts.retry))) {
        rows.push(old);
        log(`${label} kept     ${String(old.status).padEnd(15)} ${name}`);
        continue;
      } else {
        try {
          let args: Record<string, Json>, source: string;
          if (fx) {
            args = await fill(fx, i);
            replayed.add(fx);
            source = `fixture (${fx.skill})`;
          } else {
            const [made, how] = js.synthesize(tool.inputSchema ?? {});
            args = made;
            source = `synthesized (${how})`;
          }
          rec.gate = target.policy.decideCall(tool, args)[1];
          const reply = await s.callTool(name, args);
          const status = classify(reply);
          const result = resultOf(reply) ?? {};
          const payload = payloadOf(result);
          const { mode, sensitive } = target.policy.storage(name);
          Object.assign(rec, {
            status, arguments: sensitive ? redact(args) : args, arguments_redacted: sensitive, argument_source: source,
            seconds: reply.seconds, bytes: reply.bytes, attempts: reply.attempts ?? 1, http_status: reply.httpStatus, stored: mode,
            shape: [...ANSWERED, "hidden_error"].includes(status) ? shape(payload) : null,
            content_types: [...new Set((Array.isArray(result.content) ? result.content : []).map((c: Json) => String(c?.type)))].sort(),
            has_structured_content: "structuredContent" in result,
            contract: resultOf(reply) ? contract(tool, result) : null,
            result: mode === "full" ? result : mode === "redacted" ? redactResult(result) : null,
            note: ANSWERED.includes(status) ? null : scrub(["tool_error", "hidden_error"].includes(status) ? payload : describe(reply)),
          });
          // Under "shape" a server's error text is not kept: it can name hosts, organizations or people.
          // It is shown once on the console so a fixture can be corrected.
          if (mode === "shape" && rec.note) {
            shown = String(rec.note);
            rec.note = `(${status}; message not stored)`;
          }
          if (fx && ANSWERED.includes(status)) {
            const missed = keep(fx, payload);
            if (missed.length) rec.save_missed = missed;
          }
        } catch (e) {
          if (e instanceof MissingValue) Object.assign(rec, { status: "skipped", note: `needs the saved value ${e.message} from an earlier fixture` });
          else if (e instanceof PolicyDenied) Object.assign(rec, { status: "not_called", note: e.message });
          else throw e;
        }
      }
      writeJson(file, rec);
      appendJsonl(path.join(outdir, "attempts.jsonl"), { called_at: rec.called_at, tool: name, status: rec.status, seconds: rec.seconds ?? null, bytes: rec.bytes ?? null, argument_source: rec.argument_source ?? null });
      rows.push(rec);
      const secs = typeof rec.seconds === "number" ? `${rec.seconds.toFixed(2)}s` : "-";
      log(`${label} ${secs.padStart(8)} ${String(rec.status).padEnd(15)} ${name}  ${(shown || String(rec.note ?? "")).slice(0, 110)}`);
      if (rec.http_status === 401) {
        log("The token was rejected after a refresh. Stopping; log in again and rerun to continue.");
        break;
      }
    }
  });
  return rows;
}

/** Every smoke record of a date. */
export function load(target: Target, endpoint: string, date: string): Json[] {
  const dir = target.dataDir(date, ["smoke", endpoint], false);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => readJson(path.join(dir, f)));
}

/** The first answering record per tool whose arguments can be sent again: the baseline of the later stages. */
export function baselines(target: Target, endpoint: string, date: string): Map<string, Json> {
  const out = new Map<string, Json>();
  for (const r of load(target, endpoint, date)) if (!out.has(r.tool) || (out.get(r.tool).status !== "ok" && r.status === "ok")) out.set(r.tool, r);
  return out;
}

export function findings(rows: Json[]): Finding[] {
  const out: Finding[] = [];
  for (const r of rows) {
    const guess = String(r.argument_source ?? "").includes("guess");
    if (r.status === "hidden_error") out.push(finding("result-hidden-error", "warning", "dynamic", "The call returned a result that is not marked isError and whose payload reports a failure. A client that checks the flag reads it as success.", r.tool));
    else if (["tool_error", "rpc_error"].includes(r.status) && !guess) out.push(finding("smoke-call-failed", "warning", "dynamic", `A call with arguments from a fixture, an example or a default was answered with ${r.status}.`, r.tool, r.note));
    else if (["http_error", "transport_error"].includes(r.status)) out.push(finding("smoke-no-answer", "warning", "dynamic", `The call got no answer (${r.status}).`, r.tool, r.note));
    if (r.contract?.violations?.length) out.push(finding("output-schema-violated", "error", "dynamic", "The result does not conform to the tool's own outputSchema.", r.tool, r.contract.violations.slice(0, 5)));
    if (ANSWERED.includes(r.status) && (r.bytes ?? 0) > 100 * 1024) out.push(finding("result-large", "note", "dynamic", `The result is ${Math.round(r.bytes / 1024)} KB for a minimal call.`, r.tool));
    if (ANSWERED.includes(r.status) && (r.seconds ?? 0) > 10) out.push(finding("result-slow", "note", "dynamic", `The call took ${Math.round(r.seconds)} seconds.`, r.tool));
  }
  return out;
}
