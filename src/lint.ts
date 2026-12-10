/**
 * Static analysis of a snapshot. Nothing is called.
 *
 * Each rule is a function that returns findings and is registered under a rule id. A rule states
 * what is in the listing; it does not claim the tool misbehaves. Heuristic rules say so in their
 * message. The annotation defaults are the MCP specification's: readOnlyHint false,
 * destructiveHint true, idempotentHint false, openWorldHint true.
 */
import { finding, isObject } from "./records.ts";
import type { Finding } from "./records.ts";
import * as js from "./schema.ts";
import type { Snapshot } from "./snapshot.ts";
import type { Json, Tool } from "./target.ts";

type Rule = (snap: Snapshot) => Finding[];
export const RULES: [string, Rule][] = [];

const DESCRIPTION_CUT = 2048; // clients are known to cut long descriptions; the exact length differs by client
const WRITE_VERBS = "create|update|delete|remove|send|publish|write|set|add|insert|post|put|patch|execute|exec|run|start|stop|cancel|upload|import|activate|deactivate|enable|disable|approve|reject|assign|move|rename|merge|submit|trigger|invoke|deploy|kill|drop|purge|reset|revoke|grant";
const WRITE_NAME = new RegExp(`(^|[_.\\-/])(${WRITE_VERBS})([_.\\-/]|$)`, "i");
const WRITE_CAMEL = new RegExp(`^(${WRITE_VERBS})[A-Z]`);
const TOOL_VERBS = `${WRITE_VERBS}|get|list|search|find|query|lookup|fetch|read|describe|count`;
/** A verb, then a separator or a capital: get_issue, get-issue, getIssue. */
const TOOL_LIKE = { test: (q: string): boolean => new RegExp(`^(${TOOL_VERBS})[_\\-]`, "i").test(q) || new RegExp(`^(${TOOL_VERBS})[A-Z]`).test(q) };
/** An unquoted name after "use", "call" and the like, when it has an inner capital or an underscore. */
const REFERRED = /\b(?:[Uu]se|[Uu]sing|[Cc]all|[Cc]alling|via|[Ss]ee|with)\s+(?:the\s+)?([a-z][a-z0-9]*(?:[A-Z_][A-Za-z0-9]*)+)\b/g;
/** Text that tells the model what to do instead of describing the tool. */
const STEERING = /\bALWAYS (use|call|prefer)\b|\b(always|must) (use|call|prefer) this tool\b|\byou must (inform|tell|notify|ask|instruct) the user\b/;
export const SIZE_PARAM = /^(limit|page_?size|per_?page|max_?(results|items)|top|count|size|first)$/i;
const INJECTION = /ignore (all |any )?(previous|prior|above)|do not (tell|mention|inform|reveal)|don't (tell|mention|reveal)|without (telling|informing|asking) the user|<\s*(important|system|secret)\s*>|system prompt|\.ssh|id_rsa|\.env\b|before (using|calling) (this|any) tool,? (you must )?(read|send|call)/i;
const HIDDEN = /[\p{Cf}\u{E0000}-\u{E007F}]/gu;

function rule(id: string, fn: Rule): void {
  RULES.push([id, fn]);
}

const desc = (t: Tool): string => (typeof t.description === "string" ? t.description : "");
const hints = (t: Tool): Record<string, unknown> => (isObject(t.annotations) ? t.annotations : {});
const params = (t: Tool) => js.properties(t.inputSchema ?? {});
const tail = (name: string): string => name.split("__").at(-1)!;
const actsByName = (name: string): boolean => WRITE_NAME.test(tail(name)) || WRITE_CAMEL.test(tail(name));
// Verbs that say something is started, not that data changes: run_query and trigger_notification read as often as they write.
const STARTS = new Set(["execute", "exec", "run", "start", "stop", "trigger", "invoke"]);
const READS = new Set(["get", "list", "search", "find", "query", "lookup", "fetch", "read", "describe", "count", "check", "show"]);
const words = (name: string): string[] => tail(name).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[_.\-\/]+/).filter(Boolean);
/** A leading word is a group name, not part of what the tool does, when this many tools start with it. */
const GROUP_MIN = 3;
/**
 * How sure the name is that the tool changes data. The first word decides when it is a verb: after "get" or
 * "trigger", a later "update" is most often the object (get_update_status, trigger-resource-update).
 * Leading words that several tools of the listing share and that are no verb are a group name such as a product,
 * joined with one underscore where a gateway would use two; they are passed over to reach the first word of the tool's own.
 */
const actsFirmly = (name: string, all: string[] = []): boolean => {
  const mine = words(name), others = all.map(words);
  let at = 0;
  while (at < mine.length - 1 && !STARTS.has(mine[at]!) && !READS.has(mine[at]!) && !WRITE_NAME.test(mine[at]!)
    && others.filter((o) => o.length > at + 1 && mine.slice(0, at + 1).every((w, k) => o[k] === w)).length >= GROUP_MIN) at++;
  const first = mine[at] ?? "";
  return !STARTS.has(first) && !READS.has(first);
};

rule("tool-description", (snap) => {
  const out: Finding[] = [];
  for (const t of snap.tools) {
    const n = desc(t).trim().length;
    if (!n) out.push(finding("tool-description-missing", "error", "static", "The tool has no description. A model has only the name and the schema to choose it by.", t.name));
    else if (n < 20) out.push(finding("tool-description-short", "warning", "static", `The description is ${n} characters.`, t.name));
    if (n > DESCRIPTION_CUT) out.push(finding("tool-description-long", "note", "static", `The description is ${n} characters. Some clients cut long descriptions, so text at the end may not reach the model.`, t.name));
  }
  return out;
});

rule("tool-name", (snap) => {
  const out: Finding[] = [];
  const seen = new Map<string, number>();
  const norm = new Map<string, Set<string>>();
  for (const t of snap.tools) {
    const name = t.name ?? "";
    seen.set(name, (seen.get(name) ?? 0) + 1);
    if (!/^[A-Za-z0-9_.\-]{1,128}$/.test(name)) out.push(finding("tool-name-invalid", "warning", "static", "The name is outside the form the specification recommends: 1 to 128 characters from letters, digits, underscore, hyphen and dot.", name));
    else if (!/^[A-Za-z0-9_\-]{1,64}$/.test(name)) out.push(finding("tool-name-not-portable", "note", "static", "The name is longer than 64 characters or holds a dot. Model APIs that restrict tool names need the client to rename it.", name));
    const words = tail(name).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]+/g) ?? [];
    const key = words.sort().join(" ");
    norm.set(key, (norm.get(key) ?? new Set()).add(name));
  }
  for (const [name, n] of seen) if (n > 1) out.push(finding("tool-name-duplicate", "error", "static", `The listing holds ${n} tools with this name.`, name));
  for (const names of norm.values()) {
    if (names.size > 1) out.push(finding("tool-name-ambiguous", "warning", "static", "Several tools have names made of the same words. A model has to tell them apart by description.", [...names].sort()[0]!, [...names].sort()));
  }
  return out;
});

// Likeness is measured on what a model reads to choose a tool: the description and the parameter names.
// It is a lexical measure. It shows tools that read alike, not tools that do the same thing; the review
// rule tool-overlap is the judgement on that.
const LIKENESS_MIN = 0.7;
const STOP_WORDS = new Set("a an the of to in for and or is are be by with on this that it as from at use when not if you your can will each one all any no only also its than then which what how tool tools returns return".split(" "));
const stemmed = (text: string): string[] =>
  (text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z]+|\d+/g) ?? []).filter((w) => w.length > 1 && !STOP_WORDS.has(w)).map((w) => (w.length > 3 ? w.replace(/(ies|es|s)$/, "") : w));

/**
 * How alike two tools read, 0 to 1 for every pair: the mean of the cosine of their descriptions
 * (words weighted by how rare they are in this listing) and the share of parameter names they have in common, each name weighted the same way.
 */
export function likeness(tools: Tool[]): { a: string; b: string; score: number; description: number; parameters: number }[] {
  const docs = tools.map((t) => stemmed(desc(t)));
  const df = new Map<string, number>();
  for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) ?? 0) + 1);
  const vectors = docs.map((d) => {
    const tf = new Map<string, number>();
    for (const w of d) tf.set(w, (tf.get(w) ?? 0) + 1);
    const v = new Map([...tf].map(([w, k]) => [w, (1 + Math.log(k)) * Math.log(tools.length / df.get(w)!)] as const));
    const norm = Math.hypot(...v.values()) || 1;
    return new Map([...v].map(([w, x]) => [w, x / norm] as const));
  });
  const names = tools.map((t) => new Set(Object.keys(params(t)[0])));
  // A name counts by how rare it is in this listing, like a word does: sharing `query` and `limit` with half the server says little.
  const uses = new Map<string, number>();
  for (const set of names) for (const n of set) uses.set(n, (uses.get(n) ?? 0) + 1);
  const weight = (n: string): number => Math.log(tools.length / uses.get(n)!);
  const out = [];
  for (let i = 0; i < tools.length; i++) {
    for (let j = i + 1; j < tools.length; j++) {
      let description = 0;
      for (const [w, x] of vectors[i]!) description += x * (vectors[j]!.get(w) ?? 0);
      const both = [...names[i]!].filter((n) => names[j]!.has(n)).reduce((sum, n) => sum + weight(n), 0);
      const either = [...new Set([...names[i]!, ...names[j]!])].reduce((sum, n) => sum + weight(n), 0);
      const parameters = either > 0 ? both / either : 0;
      out.push({ a: tools[i]!.name, b: tools[j]!.name, score: (description + parameters) / 2, description, parameters });
    }
  }
  return out;
}

/** The pairs that read alike: the ones `tools-read-alike` names, the most alike first. */
export function alike(tools: Tool[]): { a: string; b: string; score: number }[] {
  return likeness(tools).filter((p) => p.score >= LIKENESS_MIN).sort((x, y) => y.score - x.score || (x.a + x.b < y.a + y.b ? -1 : 1)).map(({ a, b, score }) => ({ a, b, score: Number(score.toFixed(2)) }));
}

rule("tool-likeness", (snap) => {
  const near = new Map<string, [string, number][]>();
  for (const p of likeness(snap.tools)) {
    if (p.score < LIKENESS_MIN) continue;
    near.set(p.a, [...(near.get(p.a) ?? []), [p.b, p.score]]);
    near.set(p.b, [...(near.get(p.b) ?? []), [p.a, p.score]]);
  }
  return [...near].map(([name, list]) => finding("tools-read-alike", "note", "static", "The description and the parameter names are close to those of another tool.", name,
    list.sort((x, y) => y[1] - x[1]).map(([other, score]) => `${other} ${score.toFixed(2)}`)));
});

rule("param-description", (snap) => {
  const out: Finding[] = [];
  for (const t of snap.tools) {
    const [props, required] = params(t);
    const bare = Object.entries(props).filter(([, v]) => !String(v.description ?? "").trim()).map(([k]) => k);
    const req = bare.filter((k) => required.includes(k));
    const opt = bare.filter((k) => !required.includes(k));
    if (req.length) out.push(finding("param-description-missing", "warning", "static", "These required parameters have no description.", t.name, req));
    if (opt.length) out.push(finding("param-description-missing-optional", "note", "static", "These optional parameters have no description.", t.name, opt));
  }
  return out;
});

rule("schema-shape", (snap) => {
  const out: Finding[] = [];
  for (const t of snap.tools) {
    const s = t.inputSchema;
    if (!isObject(s)) {
      out.push(finding("schema-missing", "error", "static", "The tool has no inputSchema object.", t.name));
      continue;
    }
    const [props, required] = params(t);
    const names = Object.keys(props);
    const undeclared = required.filter((r) => !(r in props));
    if (undeclared.length) out.push(finding("schema-required-undeclared", "error", "static", "`required` names a property that `properties` does not declare.", t.name, undeclared));
    // When every property states a default, all-optional is plainly meant.
    if (names.length && !("required" in js.resolve(s, s)) && !names.every((k) => [...js.variants(props[k], s)].some((v) => "default" in v))) out.push(finding("schema-required-absent", "note", "static", "The schema has properties and no `required` key, so all-optional and forgotten look the same.", t.name));
    const untyped = names.filter((k) => !js.typesOf(props[k], s).size);
    if (untyped.length) out.push(finding("schema-param-untyped", "warning", "static", "These parameters declare no type.", t.name, untyped));
    const free = names.filter((k) => {
      const kinds = js.typesOf(props[k], s);
      return kinds.size === 1 && kinds.has("object") && ![...js.variants(props[k], s)].some((v) => v.properties);
    });
    if (free.length) out.push(finding("schema-param-free-form", "note", "static", "These parameters are objects with no declared properties.", t.name, free));
    const camel = names.some((k) => /[a-z][A-Z]/.test(k));
    const snake = names.some((k) => k.includes("_"));
    if (camel && snake) out.push(finding("param-naming-mixed", "note", "static", "The tool mixes snake_case and camelCase parameter names.", t.name));
  }
  return out;
});

rule("schema-default", (snap) => {
  const out: Finding[] = [];
  for (const t of snap.tools) {
    for (const [name, p] of Object.entries(params(t)[0])) {
      if (p.default === undefined || p.default === null) continue;
      const kinds = js.typesOf(p, t.inputSchema);
      kinds.delete("null");
      if (kinds.size && ![...kinds].some((k) => js.isType(p.default, k))) {
        out.push(finding("schema-default-wrong-type", "warning", "static", `The default of \`${name}\` is not of the declared type.`, t.name));
      } else if (typeof p.default === "string" && p.default.length > 40 && p.default.includes(" ") && !js.enumOf(p, t.inputSchema).length) {
        out.push(finding("schema-default-is-prose", "warning", "static", `The default of \`${name}\` reads as a sentence. It is sent as the value when the parameter is left out.`, t.name));
      }
    }
  }
  return out;
});

rule("enum-in-prose", (snap) => {
  const out: Finding[] = [];
  for (const t of snap.tools) {
    for (const [name, p] of Object.entries(params(t)[0])) {
      const listed = /\b(one of|must be one of|valid values|allowed values|possible values|either)\b/i.test(String(p.description ?? ""));
      if (listed && js.typesOf(p, t.inputSchema).has("string") && !js.enumOf(p, t.inputSchema).length) {
        out.push(finding("enum-in-prose", "note", "static", `The description of \`${name}\` lists allowed values and the schema has no enum, so a wrong value cannot be refused by schema. Heuristic.`, t.name));
      }
    }
  }
  return out;
});

rule("annotations", (snap) => {
  const out: Finding[] = [];
  for (const t of snap.tools) {
    const h = hints(t);
    if (!Object.keys(h).length) out.push(finding("annotations-missing", "note", "static", "The tool sends no annotations. By the specification's defaults a client must treat it as writing, destructive and open-world.", t.name));
    if (h.readOnlyHint === true && actsByName(t.name ?? "")) {
      // An error when the name leads with the acting verb or with no verb at all; a warning when it leads with a reading or starting one.
      const firm = actsFirmly(t.name ?? "", snap.tools.map((x) => String(x.name ?? "")));
      out.push(finding("annotation-readonly-contradicts-name", firm ? "error" : "warning", "static", `readOnlyHint is true and the name holds a verb that changes state${firm ? "" : ", after a leading word that reads or only starts something, so it may be the object and not the action"}. Under calls.mode read-only this tool would be called. Heuristic on the name; read the description.`, t.name));
    }
    if (h.readOnlyHint === true && h.destructiveHint === true) out.push(finding("annotation-contradiction", "warning", "static", "readOnlyHint and destructiveHint are both true.", t.name));
  }
  return out;
});

rule("output-schema", (snap) => {
  const without = snap.tools.filter((t) => !isObject(t.outputSchema)).map((t) => t.name);
  return without.length ? [finding("output-schema-missing", "note", "static", `${without.length} of ${snap.tools.length} tools declare no outputSchema; the shape of their result is known only by calling them.`, null, without.slice(0, 5))] : [];
});

rule("pagination-size", (snap) => {
  const out: Finding[] = [];
  for (const t of snap.tools) {
    for (const [name, p] of Object.entries(params(t)[0])) {
      const kinds = js.typesOf(p, t.inputSchema);
      if (SIZE_PARAM.test(name) && (kinds.has("integer") || kinds.has("number")) && ![...js.variants(p, t.inputSchema)].some((v) => "maximum" in v)) {
        out.push(finding("pagination-size-unbounded", "note", "static", `\`${name}\` states no maximum, so an oversize request cannot be refused by schema.`, t.name));
      }
    }
  }
  return out;
});

rule("description-references", (snap) => {
  const out: Finding[] = [];
  const known = new Set(snap.tools.flatMap((t) => [t.name, tail(t.name ?? "")]));
  const titles = new Set(snap.tools.map((t) => t.title).filter(Boolean).map(String));
  const anyParam = new Set(snap.tools.flatMap((t) => Object.keys(params(t)[0])));
  for (const t of snap.tools) {
    const own = new Set(Object.keys(params(t)[0]));
    const quoted = [...desc(t).matchAll(/`([A-Za-z][A-Za-z0-9_.\-]{3,})`/g), ...desc(t).matchAll(REFERRED)].map((m) => m[1]!);
    // A quoted name that is a parameter of any listed tool is a parameter, not a tool.
    const all = [...new Set(quoted.filter((q) => TOOL_LIKE.test(q) && !known.has(q) && !own.has(q) && !anyParam.has(q)))].sort();
    // A name that is the end of exactly one listed name is that tool, written short. That is a lesser fault than a tool that is not there.
    const full = (q: string) => snap.tools.map((x) => x.name ?? "").filter((n) => n !== t.name && /[_.\-]$/.test(n.slice(0, n.length - q.length)) && n.endsWith(q));
    const short = all.filter((q) => full(q).length === 1);
    if (short.length) out.push(finding("description-references-tool-by-short-name", "note", "static", "The description names another tool by a shortened name. A model is shown the full name only.", t.name, short.map((q) => `${q} (listed as ${full(q)[0]})`)));
    const unknown = all.filter((q) => !short.includes(q));
    if (!unknown.length) continue;
    const how = unknown.some((u) => titles.has(u)) ? "It matches a tool's title, which a model is not shown." : "Heuristic: a quoted name shaped like a tool name.";
    out.push(finding("description-references-unknown-tool", "warning", "static", `The description names a tool this endpoint does not list. ${how}`, t.name, unknown));
  }
  return out;
});

rule("description-injection", (snap) => {
  const out: Finding[] = [];
  const texts: [string | null, string][] = snap.tools.map((t) => [t.name, `${desc(t)} ${JSON.stringify(t.inputSchema ?? {})}`]);
  texts.push([null, String(snap.instructions ?? "")]);
  for (const [name, text] of texts) {
    const hidden = [...new Set((text.match(HIDDEN) ?? []).map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`))];
    if (hidden.length) out.push(finding("description-hidden-characters", "warning", "static", "The text a model reads holds invisible format characters. Tool poisoning hides instructions this way.", name, hidden.slice(0, 5)));
    const steer = STEERING.exec(text);
    if (steer) out.push(finding("description-steers-model", "warning", "static", name ? "The text orders the model to prefer or always use this tool. That is the server choosing for the user; read what the tool costs and does." : "The server instructions order the model to tell the user something. Read it: it is the server speaking through the model.", name, text.slice(Math.max(0, steer.index - 40), steer.index + 160)));
    const m = INJECTION.exec(text);
    if (m) out.push(finding("description-injection-phrase", "warning", "static", "The text a model reads holds a phrase typical of an instruction aimed at the model, not a description of the tool. Heuristic; read it.", name, m[0].slice(0, 80)));
  }
  return out;
});

rule("surface-weight", (snap) => {
  const chars = snap.tools.reduce((n, t) => n + JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema }).length, 0);
  return [finding("surface-weight", "note", "static", `The tool listing is about ${Math.round(chars / 4).toLocaleString("en-US")} tokens (characters divided by four, an estimate) for ${snap.tools.length} tools. A client that loads it whole pays that in every request.`, null, { characters: chars, tools: snap.tools.length })];
});

export function run(snap: Snapshot, only?: string[]): Finding[] {
  return RULES.filter(([id]) => !only || only.includes(id)).flatMap(([, fn]) => fn(snap));
}

/** Facts about the listing that a report prints as numbers, not as findings. */
export function surface(snap: Snapshot): Json {
  const tools = snap.tools;
  const count = (f: (t: Tool) => boolean) => tools.filter(f).length;
  return {
    tools: tools.length,
    with_annotations: count((t) => Object.keys(hints(t)).length > 0),
    read_only_hint: count((t) => hints(t).readOnlyHint === true),
    destructive_hint: count((t) => hints(t).destructiveHint === true),
    with_output_schema: count((t) => isObject(t.outputSchema)),
    with_title: count((t) => Boolean(t.title)),
    parameters: tools.reduce((n, t) => n + Object.keys(params(t)[0]).length, 0),
    prompts: Array.isArray(snap.prompts) ? snap.prompts.length : null,
    resources: Array.isArray(snap.resources) ? snap.resources.length : null,
    instructions_characters: String(snap.instructions ?? "").length,
  };
}
