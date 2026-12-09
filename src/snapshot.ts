/**
 * Snapshots: what one endpoint lists, captured directly and never edited.
 *
 * <endpoint>.<stamp>.json in the target's snapshots directory holds the initialize result and the
 * full tools, prompts, resources and resource template lists, each entry as the server sent it.
 * Key order inside an entry is the server's. The stamp is the local time of capture, as
 * YYYY-MM-DDTHHMMSS, so there can be several a day and the names sort by time. A stage of a date
 * reads the newest snapshot up to the end of that date.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Session, describe } from "./client.ts";
import { finding, now, readJson, writeJson } from "./records.ts";
import type { Finding } from "./records.ts";
import { TODAY, stamp } from "./target.ts";
import type { Json, Target, Tool } from "./target.ts";

export interface Snapshot {
  target: string;
  endpoint: string;
  captured: string;
  tools: Tool[];
  [key: string]: Json;
}

// [snapshot key, list method, result field, capability that declares it]
const LISTS: [string, string, string, string][] = [
  ["tools", "tools/list", "tools", "tools"],
  ["prompts", "prompts/list", "prompts", "prompts"],
  ["resources", "resources/list", "resources", "resources"],
  ["resource_templates", "resources/templates/list", "resourceTemplates", "resources"],
];

export function pathFor(target: Target, endpoint: string, at: string): string {
  return path.join(target.snapshotsDir(), `${endpoint}.${at}.json`);
}

/** The stamps of every snapshot of the endpoint, oldest first. `upTo` keeps those taken on or before that date. */
export function stamps(target: Target, endpoint: string, upTo?: string): string[] {
  const dir = target.snapshotsDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.startsWith(`${endpoint}.`) && f.endsWith(".json")).map((f) => f.slice(endpoint.length + 1, -5))
    .filter((s) => /^\d{4}-\d{2}-\d{2}T\d{6}$/.test(s) && (!upTo || s.slice(0, 10) <= upTo)).sort();
}

/** The newest snapshot, or the newest whose stamp starts with `when` (a date, or a whole stamp). null when there is none. */
export function load(target: Target, endpoint: string, when?: string): Snapshot | null {
  const pick = stamps(target, endpoint).filter((s) => !when || s.startsWith(when)).at(-1);
  return pick ? readJson(pathFor(target, endpoint, pick)) : null;
}

/**
 * Capture a snapshot now, under a new name: a snapshot is never overwritten. A snapshot is of
 * the moment it is taken, so for an earlier `date` the newest one of that date is returned.
 */
export async function capture(target: Target, endpoint = "main", date = TODAY): Promise<{ file: string; snap: Snapshot; created: boolean }> {
  if (date !== TODAY) {
    const old = stamps(target, endpoint).filter((s) => s.startsWith(date)).at(-1);
    if (!old) throw new Error(`no snapshot of ${target.id}/${endpoint} was taken on ${date}, and one cannot be taken now for a past date`);
    return { file: pathFor(target, endpoint, old), snap: readJson(pathFor(target, endpoint, old)), created: false };
  }
  const at = stamp();
  const file = pathFor(target, endpoint, at);
  if (fs.existsSync(file)) return { file, snap: readJson(file), created: false };
  const ep = target.policy.endpoint(endpoint);
  const snap = await Session.use(target, endpoint, async (s) => {
    const caps = s.init.capabilities ?? {};
    const out: Snapshot = {
      target: target.id, endpoint, transport: ep.transport,
      address: ep.url ?? ep.command!.join(" "),
      captured: at, captured_at: now(),
      capture_method: "Direct initialize and list calls by src/snapshot.ts.",
      protocol_version: s.init.protocolVersion ?? null,
      server_info: s.init.serverInfo ?? null,
      capabilities: caps,
      instructions: s.init.instructions ?? null,
      tools: [],
    };
    for (const [key, method, field, cap] of LISTS) {
      if (key !== "tools" && !(cap in caps)) {
        out[key] = null; // not declared, not asked
        continue;
      }
      const { items, pages, failed } = await s.listAll(method, field);
      if (failed && key === "tools") throw new Error(`tools/list failed: ${describe(failed)}`);
      const id = (t: Json) => String(t.name ?? t.uri ?? t.uriTemplate ?? "");
      out[key] = failed ? null : items.sort((a, b) => (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0));
      out[`${key}_pages`] = pages;
    }
    out.tool_count = out.tools.length;
    return out;
  });
  writeJson(file, snap);
  return { file, snap, created: true };
}

/** A hash of everything a model or a client is told about a tool. A change is a change of contract. */
export function fingerprint(tool: Tool): string {
  const keep = ["description", "inputSchema", "outputSchema", "annotations", "title"].map((k) => tool[k] ?? null);
  return crypto.createHash("sha256").update(canonical(keep)).digest("hex").slice(0, 16);
}

function canonical(x: Json): string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (x !== null && typeof x === "object") return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canonical(x[k])}`).join(",")}}`;
  return JSON.stringify(x) ?? "null";
}

const FIELDS = ["description", "inputSchema", "outputSchema", "annotations", "title"];

/** What changed between two snapshots of one endpoint. A rename is guessed from an identical fingerprint. */
export function diff(older: Snapshot, newer: Snapshot): Json {
  const a = new Map(older.tools.map((t) => [t.name, t]));
  const b = new Map(newer.tools.map((t) => [t.name, t]));
  let removed = [...a.keys()].filter((n) => !b.has(n)).sort();
  let added = [...b.keys()].filter((n) => !a.has(n)).sort();
  const renamed: { from: string; to: string }[] = [];
  for (const name of [...removed]) {
    const twin = added.find((n) => fingerprint(b.get(n)!) === fingerprint(a.get(name)!));
    if (twin) {
      renamed.push({ from: name, to: twin });
      removed = removed.filter((n) => n !== name);
      added = added.filter((n) => n !== twin);
    }
  }
  const changed: { tool: string; fields: string[] }[] = [];
  for (const name of [...a.keys()].filter((n) => b.has(n)).sort()) {
    const fields = FIELDS.filter((k) => canonical(a.get(name)![k] ?? null) !== canonical(b.get(name)![k] ?? null));
    if (fields.length) changed.push({ tool: name, fields });
  }
  const differs = (k: string) => canonical(older[k] ?? null) !== canonical(newer[k] ?? null);
  return {
    from: older.captured, to: newer.captured, tool_count: [a.size, b.size], added, removed, renamed, changed,
    server_info_changed: differs("server_info"), instructions_changed: differs("instructions"), capabilities_changed: differs("capabilities"),
    protocol_version: [older.protocol_version, newer.protocol_version],
  };
}

/** A diff as findings: a changed annotation or description on a tool that is already trusted is worth a look. */
export function diffFindings(d: Json): Finding[] {
  const out: Finding[] = [];
  for (const c of d.changed) {
    if (c.fields.includes("annotations")) out.push(finding("tool-annotations-changed", "warning", "static", "The tool's annotations changed between snapshots; the policy gate reads them.", c.tool, d.to));
    if (c.fields.includes("description")) out.push(finding("tool-description-changed", "note", "static", "The description changed between snapshots. A client that approved the tool earlier is not told.", c.tool, d.to));
    if (c.fields.includes("inputSchema")) out.push(finding("tool-input-schema-changed", "note", "static", "The input schema changed between snapshots; saved fixtures may no longer fit.", c.tool, d.to));
  }
  if (d.tool_count[0] && d.tool_count[1] < 0.8 * d.tool_count[0]) {
    out.push(finding("snapshot-short", "warning", "static", `The newer snapshot lists ${d.tool_count[1]} tools where the older listed ${d.tool_count[0]}. A listing taken while part of a server is down is short; capture again before trusting it.`));
  }
  return out;
}
