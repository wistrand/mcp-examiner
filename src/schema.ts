/**
 * JSON Schema helpers for tool schemas: walking, synthesizing arguments, and a subset validator.
 *
 * Servers write schemas in several styles: `$defs` or `definitions` with `$ref`, `anyOf` with null
 * for an optional field, a `type` list. Everything here goes through resolve() and variants() so a
 * caller does not have to care which.
 *
 * validate() covers the keywords tool schemas use (type, properties, required, additionalProperties,
 * items, enum, const, anyOf, oneOf, allOf, numeric and length bounds, pattern, local $ref). It is
 * not a full JSON Schema 2020-12 implementation; a keyword it does not know is ignored, never failed.
 */
import type { Json } from "./target.ts";
import { isObject } from "./records.ts";

type Schema = Record<string, Json>;

/** Follow a local $ref (#/$defs/x, #/definitions/x). Anything else is returned as it is. */
export function resolve(schema: Json, root: Json): Schema {
  let depth = 0;
  while (isObject(schema) && typeof schema.$ref === "string" && schema.$ref.startsWith("#/") && depth++ < 20) {
    let node: Json = root;
    for (const part of schema.$ref.slice(2).split("/")) node = isObject(node) ? node[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
    if (!isObject(node)) return {};
    schema = node;
  }
  return isObject(schema) ? schema : {};
}

/** The schema and every alternative under anyOf, oneOf and allOf, refs resolved. */
export function* variants(schema: Json, root?: Json, depth = 0): Generator<Schema> {
  const s = resolve(schema, root ?? schema);
  if (!Object.keys(s).length || depth > 6) return;
  yield s;
  for (const key of ["anyOf", "oneOf", "allOf"]) for (const sub of Array.isArray(s[key]) ? s[key] : []) yield* variants(sub, root ?? schema, depth + 1);
}

export function typesOf(schema: Json, root?: Json): Set<string> {
  const out = new Set<string>();
  for (const v of variants(schema, root)) {
    const t = v.type;
    for (const k of Array.isArray(t) ? t : t ? [t] : []) out.add(String(k));
    if (Array.isArray(v.enum) && !t) for (const e of v.enum) out.add(typeof e === "string" ? "string" : "number");
  }
  return out;
}

export function enumOf(schema: Json, root?: Json): Json[] {
  for (const v of variants(schema, root)) {
    if (Array.isArray(v.enum) && v.enum.length) return v.enum;
    if (isObject(v.items)) {
      const inner = enumOf(v.items, root ?? schema);
      if (inner.length) return inner;
    }
  }
  return [];
}

/** [properties, required] of an object schema, refs resolved one level. */
export function properties(schema: Json): [Record<string, Schema>, string[]] {
  const s = resolve(schema ?? {}, schema ?? {});
  const props: Record<string, Schema> = {};
  for (const [k, v] of Object.entries(isObject(s.properties) ? s.properties : {})) if (isObject(v)) props[k] = resolve(v, s);
  return [props, (Array.isArray(s.required) ? s.required : []).filter((r: Json) => typeof r === "string")];
}

export type Source = "none" | "example" | "default" | "enum" | "guess";
const ORDER: Source[] = ["none", "example", "default", "enum", "guess"];
const FORMATS: Record<string, string> = { date: "2024-01-01", "date-time": "2024-01-01T00:00:00Z", uri: "https://example.com/", email: "user@example.com" };

/** [a value that fits the schema, how it was chosen]. */
export function example(schema: Json, root: Json, depth = 0): [Json, Source] {
  let best: [Json, Source] | null = null;
  for (const v of variants(schema, root)) {
    if (Array.isArray(v.examples) && v.examples.length) return [v.examples[0], "example"];
    if ("const" in v) return [v.const, "enum"];
    if (v.default !== undefined && v.default !== null) best ??= [v.default, "default"];
    if (Array.isArray(v.enum) && v.enum.length) best ??= [v.enum[0], "enum"];
  }
  if (best) return best;
  const kinds = typesOf(schema, root);
  kinds.delete("null");
  const first = [...variants(schema, root)].find((v) => v.type && v.type !== "null") ?? {};
  if (kinds.has("string")) return [FORMATS[first.format] ?? "test", "guess"];
  if (kinds.has("integer") || kinds.has("number")) return [first.minimum ?? 1, "guess"];
  if (kinds.has("boolean")) return [false, "guess"];
  if (kinds.has("array")) return [first.minItems && isObject(first.items) && depth < 4 ? [example(first.items, root, depth + 1)[0]] : [], "guess"];
  if (kinds.has("object") && depth < 4) return [synthesize(first, root, depth + 1)[0], "guess"];
  return ["test", "guess"];
}

/** [arguments holding every required property, the weakest source used]. */
export function synthesize(schema: Json, root?: Json, depth = 0): [Record<string, Json>, Source] {
  const r = root ?? schema;
  const [props, required] = properties(resolve(schema, r));
  const args: Record<string, Json> = {};
  let worst: Source = "none";
  for (const name of required) {
    const [value, how] = example(props[name] ?? {}, r, depth);
    args[name] = value;
    if (ORDER.indexOf(how) > ORDER.indexOf(worst)) worst = how;
  }
  return [args, worst];
}

export function isType(value: Json, kind: string): boolean {
  switch (kind) {
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "number": return typeof value === "number";
    case "string": return typeof value === "string";
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return isObject(value);
    case "null": return value === null;
    default: return true;
  }
}

function same(a: Json, b: Json): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Violations as [JSON Pointer, message]. Empty means the value conforms to the keywords checked. */
export function validate(value: Json, schema: Json, root?: Json, at = "", out: [string, string][] = [], depth = 0): [string, string][] {
  const r = root ?? schema;
  const s = resolve(schema, r);
  if (!Object.keys(s).length || depth > 30 || out.length >= 20) return out;
  const here = at || "/";
  const t = s.type;
  if (t && !(Array.isArray(t) ? t : [t]).some((k: string) => isType(value, k))) {
    out.push([here, `expected ${JSON.stringify(t)}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`]);
    return out;
  }
  if (Array.isArray(s.enum) && !s.enum.some((e: Json) => same(e, value))) out.push([here, "value is not in the enum"]);
  if ("const" in s && !same(s.const, value)) out.push([here, "value is not the const"]);
  for (const key of ["anyOf", "oneOf"]) {
    if (!Array.isArray(s[key])) continue;
    const good = s[key].filter((sub: Json) => !validate(value, sub, r, at, [], depth + 1).length).length;
    if (good === 0 || (key === "oneOf" && good > 1)) out.push([here, `matches ${good} of the ${key} alternatives`]);
  }
  for (const sub of Array.isArray(s.allOf) ? s.allOf : []) validate(value, sub, r, at, out, depth + 1);
  if (isObject(value)) {
    const props = isObject(s.properties) ? s.properties : {};
    for (const name of Array.isArray(s.required) ? s.required : []) if (!(name in value)) out.push([`${at}/${name}`, "required property is missing"]);
    for (const [name, sub] of Object.entries(value)) {
      if (name in props) validate(sub, props[name], r, `${at}/${name}`, out, depth + 1);
      else if (s.additionalProperties === false) out.push([`${at}/${name}`, "property is not declared and additionalProperties is false"]);
      else if (isObject(s.additionalProperties)) validate(sub, s.additionalProperties, r, `${at}/${name}`, out, depth + 1);
    }
  } else if (Array.isArray(value)) {
    if (isObject(s.items)) value.slice(0, 50).forEach((sub, i) => validate(sub, s.items, r, `${at}/${i}`, out, depth + 1));
    if (typeof s.minItems === "number" && value.length < s.minItems) out.push([here, "fewer items than minItems"]);
    if (typeof s.maxItems === "number" && value.length > s.maxItems) out.push([here, "more items than maxItems"]);
  } else if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) out.push([here, "shorter than minLength"]);
    if (typeof s.maxLength === "number" && value.length > s.maxLength) out.push([here, "longer than maxLength"]);
    if (typeof s.pattern === "string") {
      try {
        if (!new RegExp(s.pattern, "u").test(value)) out.push([here, "does not match the pattern"]);
      } catch { /* a pattern this engine cannot compile is not the value's fault */ }
    }
  } else if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) out.push([here, "below minimum"]);
    if (typeof s.maximum === "number" && value > s.maximum) out.push([here, "above maximum"]);
  }
  return out;
}

/** Value at a JSON Pointer (RFC 6901). Throws when the path is not there. */
export function pointer(doc: Json, ptr: string): Json {
  if (ptr === "" || ptr === "/") return doc;
  if (!ptr.startsWith("/")) throw new Error(`a JSON Pointer starts with /: ${ptr}`);
  for (const raw of ptr.slice(1).split("/")) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(doc) && /^\d+$/.test(part) && Number(part) < doc.length) doc = doc[Number(part)];
    else if (isObject(doc) && part in doc) doc = doc[part];
    else throw new Error(`nothing at ${ptr}`);
  }
  return doc;
}
