/**
 * Style: a target's own rules for what a model sees, checked against the listing and the smoke records.
 *
 * targets/<id>/style.md is built like policy.md: JSON front matter between `---json` and `---`
 * (the rules, read here), then the guide as prose for people. A rule names one of the generic
 * checks in CHECKS and gives it its data: word lists, limits, patterns. Nothing in this file knows
 * a server; a house rule is data in the target.
 *
 * A rule belongs in a style file when it can be checked by looking at what a model sees: the
 * listing, a result, an error. How it is checked is one of:
 *     listing       from the snapshot
 *     calls         from the smoke records (shapes and sizes, so it works under shape storage)
 *     other rules   it takes up findings of the examiner's own rules as violations of the guide
 *     reader        a question added to the review rubric; a reviewer answers it
 *     not checked   stated in the guide, no check yet; the report says so
 *
 * A rule that fails gives a style violation: a finding with `requirement` set to the rule's level
 * (must, should, may). Violations are counted apart from errors, warnings and notes, because a guide
 * is a convention and departing from it breaks nothing by itself. They carry the rule id style-<id>,
 * the severity "note" and the source "style"; their explanation comes from the rule's own text.
 *
 * A rule may carry `questionable`: a sentence on why the rule, or its level, is in doubt. A guide is
 * written before it is tested, and this is where a review of it is recorded, next to the rule.
 */
import { REQUIREMENTS, finding, isObject, walk } from "./records.ts";
import type { Finding, Level, Requirement } from "./records.ts";
import * as js from "./schema.ts";
import type { Snapshot } from "./snapshot.ts";
import { TargetError, frontMatter } from "./target.ts";
import type { Json, Target, Tool } from "./target.ts";

export type How = "listing" | "calls" | "other rules" | "reader" | "not checked";

export interface Rule {
  id: string;
  level: "must" | "should" | "may";
  title: string;
  why: string;
  fix?: string;
  check: string;
  [param: string]: Json;
}

export interface Style {
  file: string;
  name: string;
  /** The document the guide was written from, as an http(s) address; null when the guide names none. */
  source: string | null;
  /** A pattern removed from the front of a tool name before a name rule looks at it, for a gateway's namespace. */
  strip: RegExp | null;
  rules: Rule[];
}

const COMMON = ["signal", "questionable", "id", "level", "title", "why", "fix", "check"];
// check: [its own keys, how it is checked]
const CHECKS: Record<string, [string[], How]> = {
  "tool-name-parts": [["pattern", "prefixes", "verbs"], "listing"],
  "tool-name-max": [["max"], "listing"],
  "tool-name-banned": [["patterns"], "listing"],
  "tool-title": [["pattern"], "listing"],
  "description-max": [["max"], "listing"],
  "description-names-tool": [[], "listing"],
  "text-banned": [["terms"], "listing"],
  "text-spelling": [["terms"], "listing"],
  "parameter-vocabulary": [["concepts"], "listing"],
  "parameter-banned": [["patterns"], "listing"],
  "schema-keywords-banned": [["keywords"], "listing"],
  "schema-closed": [[], "listing"],
  "annotations-complete": [["hints"], "listing"],
  "enum-values": [["parameter", "values"], "listing"],
  "instructions-max": [["max"], "listing"],
  "result-keys": [["required"], "calls"],
  "result-key-vocabulary": [["concepts"], "calls"],
  "result-max-bytes": [["max"], "calls"],
  adopt: [["rules"], "other rules"],
  reader: [["question"], "reader"],
  none: [[], "not checked"],
};

export function how(rule: Rule): How {
  return CHECKS[rule.check]![1];
}

/** The target's style rules, or null when it has no style.md. An unknown key or check is an error. */
export function load(target: Target): Style | null {
  const file = target.styleFile();
  if (!file) return null;
  const bad = (what: string): never => {
    throw new TargetError(`${file}: ${what}`);
  };
  let doc: Json;
  try {
    doc = JSON.parse(frontMatter(file, "---json")[0]);
  } catch (e) {
    if (e instanceof TargetError) throw e;
    return bad(`the front matter is not JSON: ${(e as Error).message}`);
  }
  const extra = Object.keys(doc).filter((k) => !["schema", "name", "source", "tool_name_strip", "rules"].includes(k));
  if (extra.length) bad(`unknown key(s): ${extra.join(", ")}`);
  if (doc.schema !== 1) bad("schema must be 1");
  if (doc.source !== undefined && !(typeof doc.source === "string" && /^https?:\/\/\S+$/.test(doc.source))) bad("source must be an http or https address");
  if (!Array.isArray(doc.rules)) bad("rules must be a list");
  const regex = (text: Json, where: string, flags = ""): RegExp => {
    try {
      return new RegExp(String(text), flags);
    } catch {
      return bad(`${where} is not a regular expression: ${text}`);
    }
  };
  const seen = new Set<string>();
  for (const r of doc.rules as Rule[]) {
    if (!isObject(r) || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(String(r.id ?? ""))) bad(`a rule needs an id in kebab-case; got ${JSON.stringify(r?.id)}`);
    const at = `rule ${r.id}`;
    if (seen.has(r.id)) bad(`${at} is defined twice`);
    seen.add(r.id);
    if (!REQUIREMENTS.includes(r.level)) bad(`${at}: level must be one of ${REQUIREMENTS.join(", ")}`);
    if (!(r.check in CHECKS)) bad(`${at}: check must be one of ${Object.keys(CHECKS).join(", ")}`);
    for (const k of ["title", "why"]) if (typeof r[k] !== "string" || !r[k]) bad(`${at}: ${k} is required`);
    const unknown = Object.keys(r).filter((k) => !COMMON.includes(k) && !CHECKS[r.check]![0].includes(k));
    if (unknown.length) bad(`${at}: unknown key(s) for check ${r.check}: ${unknown.join(", ")}`);
    for (const k of ["prefixes", "verbs", "patterns", "keywords", "hints", "values", "required", "rules"]) {
      if (r[k] !== undefined && !(Array.isArray(r[k]) && r[k].every((x: Json) => typeof x === "string"))) bad(`${at}: ${k} must be a list of strings`);
    }
    if (r.max !== undefined && typeof r.max !== "number") bad(`${at}: max must be a number`);
    if (r.pattern !== undefined) regex(r.pattern, `${at}: pattern`);
    if (r.parameter !== undefined) regex(r.parameter, `${at}: parameter`);
    for (const p of r.patterns ?? []) regex(p, `${at}: a pattern`);
    if (r.check === "text-banned") for (const t of r.terms ?? []) if (!isObject(t) || typeof t.pattern !== "string") bad(`${at}: each term is {pattern, flags, use}`); else regex(t.pattern, `${at}: a term`, String(t.flags ?? ""));
    if (r.concepts !== undefined) for (const c of r.concepts) if (!isObject(c) || typeof c.use !== "string" || !Array.isArray(c.instead_of)) bad(`${at}: each concept is {use, instead_of}`);
    const need: Record<string, string[]> = {
      "tool-name-max": ["max"], "tool-name-banned": ["patterns"], "description-max": ["max"], "text-banned": ["terms"], "text-spelling": ["terms"],
      "parameter-vocabulary": ["concepts"], "parameter-banned": ["patterns"], "schema-keywords-banned": ["keywords"], "annotations-complete": ["hints"],
      "enum-values": ["parameter", "values"], "instructions-max": ["max"], "result-keys": ["required"], "result-key-vocabulary": ["concepts"],
      "result-max-bytes": ["max"], adopt: ["rules"], reader: ["question"],
    };
    for (const k of need[r.check] ?? []) if (r[k] === undefined) bad(`${at}: check ${r.check} needs ${k}`);
    if (r.signal !== undefined && r.signal !== "overlap") bad(`${at}: signal can only be "overlap"`);
    if (r.questionable !== undefined && (typeof r.questionable !== "string" || !r.questionable.trim())) bad(`${at}: questionable is a sentence on why the rule or its level is in doubt`);
  }
  return { file, name: String(doc.name ?? `${target.id} style guide`), source: doc.source ?? null, strip: doc.tool_name_strip ? regex(doc.tool_name_strip, "tool_name_strip") : null, rules: doc.rules };
}

/** The finding rule ids of the rules marked `"signal": "overlap"`: their violations say that two tools overlap. */
export function overlapRules(style: Style | null): string[] {
  return (style?.rules ?? []).filter((r) => r.signal === "overlap").map((r) => `style-${r.id}`);
}

/**
 * The rules the guide itself marks as questionable, keyed by finding rule id, each with its reason.
 * Such a rule is checked like any other; the report marks it and counts its violations apart.
 */
export function questionable(style: Style | null): Record<string, string> {
  return Object.fromEntries((style?.rules ?? []).filter((r) => typeof r.questionable === "string").map((r) => [`style-${r.id}`, r.questionable as string]));
}

/** The questions for a reviewer, keyed by finding rule id. */
export function rubric(style: Style | null): Record<string, string> {
  return Object.fromEntries((style?.rules ?? []).filter((r) => r.check === "reader").map((r) => [`style-${r.id}`, String(r.question)]));
}

/** The level of the reader rule a reviewer's finding is about, or null when the rule id is not a reader rule of this style. */
export function readerLevel(style: Style | null, ruleId: string): Requirement | null {
  const r = style?.rules.find((x) => x.check === "reader" && `style-${x.id}` === ruleId);
  return r ? (r.level as Requirement) : null;
}

type Hit = { tool: string | null; message: string; evidence?: Json; level?: Level };

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const bare = (style: Style, name: string): string => (style.strip ? name.replace(style.strip, "") : name);

/** Every text of a tool that a model reads: [where, text]. */
function texts(t: Tool): [string, string][] {
  const out: [string, string][] = [];
  if (typeof t.title === "string") out.push(["title", t.title]);
  if (typeof t.description === "string") out.push(["description", t.description]);
  for (const node of walk(t.inputSchema ?? {})) {
    if (!isObject(node.properties)) continue;
    for (const [k, v] of Object.entries(node.properties)) if (isObject(v) && typeof v.description === "string") out.push([`parameter ${k}`, v.description]);
  }
  return out;
}

/** Every named parameter of a tool, nested ones included. */
function parameters(t: Tool): [string, Json][] {
  const out: [string, Json][] = [];
  for (const node of walk(t.inputSchema ?? {})) if (isObject(node.properties)) for (const [k, v] of Object.entries(node.properties)) out.push([k, v]);
  return out;
}

/** Names that stand for a concept under another word, or in another casing: ["limit (use max_results)", ...]. */
function offVocabulary(names: Iterable<string>, concepts: Json[]): string[] {
  const out = new Set<string>();
  const canonical = new Set(concepts.map((c) => String(c.use)));
  for (const name of names) {
    if (canonical.has(name)) continue;
    const c = concepts.find((x) => norm(x.use) === norm(name) || (x.instead_of as string[]).some((v) => norm(v) === norm(name)));
    if (c) out.add(`${name} (use ${c.use})`);
  }
  return [...out].sort();
}

function check(rule: Rule, style: Style, snap: Snapshot, smoke: Json[], others: Finding[]): Hit[] {
  const out: Hit[] = [];
  const each = (f: (t: Tool) => [string, Json] | null) => {
    for (const t of snap.tools) {
      const hit = f(t);
      if (hit) out.push({ tool: t.name, message: hit[0], evidence: hit[1] });
    }
  };
  // one answered call per tool: the first that has a shape
  const answered = new Map<string, Json>();
  for (const r of smoke) if (r.status === "ok" && isObject(r.shape) && !answered.has(r.tool)) answered.set(r.tool, r);
  const keysOf = (r: Json): string[] => [...new Set(Object.keys(r.shape).flatMap((p) => p.split("/").filter((s) => s && s !== "[]")))];

  switch (rule.check) {
    case "tool-name-parts":
      each((t) => {
        const name = bare(style, String(t.name));
        const wrong: string[] = [];
        if (rule.pattern && !new RegExp(rule.pattern).test(name)) wrong.push("form");
        let rest = name;
        if (rule.prefixes) {
          const p = [...(rule.prefixes as string[])].sort((a, b) => b.length - a.length).find((x) => name === x || name.startsWith(`${x}_`));
          if (p) rest = name.slice(p.length + 1);
          else wrong.push(`start: ${name.split("_")[0]}`);
        }
        if (rule.verbs && !wrong.some((w) => w.startsWith("start"))) {
          const verb = rest.split("_")[0] ?? "";
          if (!(rule.verbs as string[]).includes(verb)) wrong.push(`verb: ${verb || "(none)"}`);
        }
        return wrong.length ? ["The name does not follow the required form.", wrong] : null;
      });
      break;
    case "tool-name-max":
      each((t) => (String(t.name).length > rule.max ? [`The name is longer than ${rule.max} characters.`, `${String(t.name).length} characters`] : null));
      break;
    case "tool-name-banned":
      each((t) => {
        const found = (rule.patterns as string[]).map((p) => bare(style, String(t.name)).match(new RegExp(p, "i"))?.[0]).filter(Boolean);
        return found.length ? ["The name holds a word or prefix the guide does not allow.", [...new Set(found)]] : null;
      });
      break;
    case "tool-title":
      each((t) => {
        if (typeof t.title !== "string" || !t.title.trim()) return ["The tool has no title.", null];
        if (t.title === t.name) return ["The title repeats the tool name.", t.title];
        return rule.pattern && !new RegExp(rule.pattern).test(t.title) ? ["The title is not in the required form.", t.title] : null;
      });
      break;
    case "description-max":
      each((t) => (String(t.description ?? "").length > rule.max ? [`The description is longer than ${rule.max} characters.`, `${String(t.description).length} characters`] : null));
      break;
    case "description-names-tool": {
      // a name counts when it is specific enough not to be an ordinary word
      const names = snap.tools.flatMap((t) => [String(t.name), bare(style, String(t.name))]).filter((n) => n.includes("_") || n.length >= 12);
      each((t) => {
        const own = [String(t.name), bare(style, String(t.name))];
        const text = texts(t).map(([, s]) => s).join("\n");
        const found = [...new Set(names.filter((n) => !own.includes(n) && new RegExp(`(^|[^A-Za-z0-9_])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_]|$)`).test(text)))];
        return found.length ? ["The description names other tools.", found.sort()] : null;
      });
      break;
    }
    case "text-banned":
      each((t) => {
        const found = new Set<string>();
        for (const term of rule.terms) for (const [, text] of texts(t)) for (const m of text.matchAll(new RegExp(term.pattern, `g${String(term.flags ?? "").replace("g", "")}`))) found.add(term.use ? `${m[0]} (use ${term.use})` : m[0]);
        return found.size ? ["The text uses words the guide does not allow.", [...found].sort()] : null;
      });
      break;
    case "text-spelling":
      each((t) => {
        const found = new Set<string>();
        for (const term of rule.terms as string[]) {
          const re = new RegExp(`(^|[^A-Za-z])(${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?![A-Za-z])`, "gi");
          for (const [, text] of texts(t)) for (const m of text.matchAll(re)) if (m[2] !== term) found.add(`${m[2]} (write ${term})`);
        }
        return found.size ? ["A name is not written as the guide writes it.", [...found].sort()] : null;
      });
      break;
    case "parameter-vocabulary":
      each((t) => {
        const off = offVocabulary(parameters(t).map(([k]) => k), rule.concepts);
        return off.length ? ["These parameters are not named with the shared vocabulary.", off] : null;
      });
      break;
    case "parameter-banned":
      each((t) => {
        const found = parameters(t).map(([k]) => k).filter((k) => (rule.patterns as string[]).some((p) => new RegExp(p, "i").test(k)));
        return found.length ? ["These parameters are of a kind the guide does not allow.", [...new Set(found)].sort()] : null;
      });
      break;
    case "schema-keywords-banned":
      each((t) => {
        const found = new Set<string>();
        for (const node of walk(t.inputSchema ?? {})) for (const k of rule.keywords as string[]) if (k in node) found.add(k);
        return found.size ? ["The input schema uses keywords the guide does not allow.", [...found].sort()] : null;
      });
      break;
    case "schema-closed":
      each((t) => {
        const open: string[] = [];
        if (isObject(t.inputSchema) && t.inputSchema.additionalProperties !== false) open.push("(the arguments)");
        for (const [k, v] of parameters(t)) if (isObject(v) && isObject(v.properties) && v.additionalProperties !== false) open.push(k);
        return open.length ? ["These objects do not set additionalProperties to false.", open] : null;
      });
      break;
    case "annotations-complete":
      each((t) => {
        const missing = (rule.hints as string[]).filter((h) => typeof t.annotations?.[h] !== "boolean");
        return missing.length ? ["These hints are not set.", missing] : null;
      });
      break;
    case "enum-values":
      each((t) => {
        const found = new Set<string>();
        for (const [k, v] of parameters(t)) {
          if (!new RegExp(rule.parameter, "i").test(k)) continue;
          for (const value of [...js.enumOf(v, t.inputSchema), ...js.enumOf(v?.items ?? {}, t.inputSchema)]) if (typeof value === "string" && !(rule.values as string[]).includes(value)) found.add(value);
        }
        return found.size ? ["These allowed values are not in the guide's list.", [...found].sort()] : null;
      });
      break;
    case "instructions-max":
      if (String(snap.instructions ?? "").length > rule.max) out.push({ tool: null, message: `The server instructions are longer than ${rule.max} characters.`, evidence: `${String(snap.instructions).length} characters` });
      break;
    case "result-keys":
      for (const [tool, r] of answered) {
        const top = new Set(Object.keys(r.shape).map((p) => p.split("/")[1]));
        const missing = (rule.required as string[]).filter((k) => !top.has(k));
        if (missing.length) out.push({ tool, message: "The result lacks these top-level keys.", evidence: missing, level: "dynamic" });
      }
      break;
    case "result-key-vocabulary":
      for (const [tool, r] of answered) {
        const off = offVocabulary(keysOf(r), rule.concepts);
        if (off.length) out.push({ tool, message: "These keys of the result are not named with the shared vocabulary.", evidence: off, level: "dynamic" });
      }
      break;
    case "result-max-bytes":
      for (const [tool, r] of answered) if ((r.bytes ?? 0) > rule.max) out.push({ tool, message: `The result of a default call is larger than ${rule.max} bytes.`, evidence: `${r.bytes} bytes`, level: "dynamic" });
      break;
    case "adopt":
      for (const f of others) if ((rule.rules as string[]).includes(f.rule)) out.push({ tool: f.tool, message: f.message, evidence: f.evidence, level: f.level });
      break;
  }
  return out;
}

/** The style violations. `others` are the findings of the examiner's own rules, for the rules that take them up. */
export function findings(style: Style | null, snap: Snapshot | null, smoke: Json[], others: Finding[]): Finding[] {
  if (!style || !snap) return [];
  return style.rules.flatMap((rule) =>
    check(rule, style, snap, smoke, others).map((h) => ({ ...finding(`style-${rule.id}`, "note", h.level ?? "static", h.message, h.tool, h.evidence ?? undefined, "style"), requirement: rule.level as Requirement })),
  );
}

export interface Row { rule: Rule; how: How; state: "checked" | "not run" | "needs a reader" | "not checked"; failing: number }

/**
 * One row per rule: how it is checked, whether that happened on this date, and how many tools depart from it.
 * `judged` are the rubric rule ids a reviewer worked through: the `rules` list of judgements.json.
 */
export function coverage(style: Style, all: Finding[], haveSnapshot: boolean, haveCalls: boolean, judged: string[]): Row[] {
  return style.rules.map((rule) => {
    const h = how(rule);
    const state = h === "not checked" ? "not checked" : h === "reader" ? (judged.includes(`style-${rule.id}`) ? "checked" : "needs a reader") : h === "calls" ? (haveCalls ? "checked" : "not run") : haveSnapshot ? "checked" : "not run";
    const hits = all.filter((f) => f.rule === `style-${rule.id}`);
    return { rule, how: h, state, failing: new Set(hits.map((f) => f.tool ?? "")).size };
  });
}
