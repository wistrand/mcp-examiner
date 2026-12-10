/**
 * What gets written to disk: findings, the shape of a result, redaction, and small file helpers.
 *
 * A finding is one observation about a target with a stable rule id. Its `level` says how it was
 * obtained, so a report can keep what was measured apart from what a model judged:
 *
 *     static        read from a snapshot, nothing called
 *     conformance   protocol methods called, no tool
 *     dynamic       tools called through the policy gate
 *     model-review  a model read the tool listing
 *     eval          a model used the tools on tasks
 *
 * Severity uses the SARIF levels: error, warning, note.
 */
import fs from "node:fs";
import path from "node:path";
import type { Json } from "./target.ts";

export type Level = "static" | "conformance" | "dynamic" | "model-review" | "eval";
export type Severity = "error" | "warning" | "note";
export const LEVELS: Level[] = ["static", "conformance", "dynamic", "model-review", "eval"];
export const SEVERITIES: Severity[] = ["error", "warning", "note"];
/** The level of a rule in a target's style guide. */
export type Requirement = "must" | "should" | "may";
export const REQUIREMENTS: Requirement[] = ["must", "should", "may"];

export interface Finding {
  rule: string;
  severity: Severity;
  level: Level;
  source: string;
  tool: string | null;
  message: string;
  evidence?: Json;
  /**
   * Set on a style violation: the level of the rule of the target's style guide that the tool departs from.
   * A violation is counted apart from errors, warnings and notes; its severity is always "note".
   */
  requirement?: Requirement;
}

export function finding(rule: string, severity: Severity, level: Level, message: string, tool: string | null = null, evidence?: Json, source = "mcpe"): Finding {
  const out: Finding = { rule, severity, level, source, tool, message };
  if (evidence !== undefined) out.evidence = evidence;
  return out;
}

export function now(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, "Z");
}

export function writeJson(file: string, doc: Json): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function readJson(file: string, fallback: Json = null): Json {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
}

export function readJsonl(file: string): Json[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

export function appendJsonl(file: string, row: Json): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + "\n");
}

export function isObject(x: unknown): x is Record<string, Json> {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}

/** Every object inside a value. */
export function* walk(x: Json): Generator<Record<string, Json>> {
  if (Array.isArray(x)) {
    for (const v of x) yield* walk(v);
  } else if (isObject(x)) {
    yield x;
    for (const v of Object.values(x)) yield* walk(v);
  }
}

/** Key paths and value types of a result, no content: {"/items/[]/id": "string", ...}. */
export function shape(x: Json, at = "", out: Record<string, string> = {}, limit = 400): Record<string, string> {
  if (Object.keys(out).length >= limit) return out;
  if (Array.isArray(x)) {
    out[at || "/"] = `array(${x.length})`;
    for (const v of x.slice(0, 3)) shape(v, `${at}/[]`, out, limit);
  } else if (isObject(x)) {
    if (!Object.keys(x).length) out[at || "/"] = "object(empty)";
    for (const [k, v] of Object.entries(x)) shape(v, `${at}/${k}`, out, limit);
  } else {
    out[at || "/"] ??= x === null || x === undefined ? "null" : typeof x;
  }
  return out;
}

const KEEP_WORDS = new Set(["type", "status", "kind", "category", "level", "severity", "protocol", "error", "message", "code", "format", "unit", "currency", "lang"]);
/** True when one whole word of the key (error_code, statusCode) is in the list. A substring does not count: passcode, information. */
const keepKey = (key: string): boolean => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some((w) => KEEP_WORDS.has(w));
const DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Replace every string that could identify a person or hold a secret. Keeps types, dates and enum-like fields. */
export function redact(x: Json, key = ""): Json {
  if (Array.isArray(x)) return x.map((v) => redact(v, key));
  if (isObject(x)) return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, redact(v, k)]));
  if (typeof x !== "string" || x === "") return x;
  if (DATE.test(x) || (keepKey(key) && x.length < 40 && !x.includes(" ") && !x.includes("@"))) return x;
  const kind = /^[^@\s]+@[^@\s]+$/.test(x) ? "email"
    : /^[0-9a-f]{16,}$/i.test(x) ? "hex"
    : /^\d{1,3}(\.\d{1,3}){3}$/.test(x) || (/^[0-9a-f:]+$/i.test(x) && x.includes(":") && x.length > 6) ? "ip"
    : x.startsWith("http") ? "url"
    : x.includes(" ") ? "text" : "token";
  return `<redacted ${kind} len=${x.length}>`;
}

/** A tools/call result with its text and structured content redacted. */
export function redactResult(result: Json): Json {
  if (!isObject(result)) return result;
  const out: Record<string, Json> = { ...result };
  if (out.structuredContent && typeof out.structuredContent === "object") out.structuredContent = redact(out.structuredContent);
  if (Array.isArray(out.content)) {
    out.content = out.content.map((c: Json) => {
      if (!isObject(c)) return c;
      if (c.type !== "text") return { type: c.type, redacted: true };
      try {
        return { ...c, text: JSON.stringify(redact(JSON.parse(c.text))) };
      } catch {
        return { ...c, text: `<redacted text len=${String(c.text).length}>` };
      }
    });
  }
  return out;
}

/** An error message cut short, with URLs, addresses and long tokens removed. Still read it before quoting it. */
export function scrub(text: unknown, limit = 300): string {
  return String(typeof text === "string" ? text : JSON.stringify(text))
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/[^\s@<>"']+@[^\s@<>"']+\.[A-Za-z]{2,}/g, "<mail>")
    .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<token>")
    .slice(0, limit);
}

export function quantile(xs: number[], q: number): number | null {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))]! : null;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
