/**
 * Pagination of tool results: is the page size honoured, does the answer say more exists, can a caller continue.
 *
 * This is about a tool's own paging parameters (limit, offset, cursor, page), not the protocol's
 * cursor on tools/list, which conformance covers. Per tool with a size parameter, at most five
 * calls starting from its smoke arguments:
 *     bigger    page size 6
 *     small     page size 2, to see whether it is the start of the bigger page
 *     next      the second page of 2, when the tool has a way to continue
 *     default   no page size at all
 *     over      a page size above the schema's maximum, or 1000 when it states none
 *
 * One line per tool in out/<target>/data/<date>/pagination/<endpoint>/pagination.jsonl: counts and flags, no content.
 */
import path from "node:path";
import { PolicyDenied, Session, payloadOf, resultOf } from "./client.ts";
import { SIZE_PARAM } from "./lint.ts";
import { REFUSED, judge } from "./negative.ts";
import { appendJsonl, finding, isObject, readJsonl, walk } from "./records.ts";
import type { Finding } from "./records.ts";
import * as js from "./schema.ts";
import * as smoke from "./smoke.ts";
import { TODAY } from "./target.ts";
import type { Json, Target } from "./target.ts";

const CONT = /^(cursor|next_?cursor|offset|page|skip|after|page_?token|next_?(page_?)?token|start|start_?at)$/i;
const NEXT_KEY = /^(next_?(cursor|offset|page|token|page_?token)?|cursor|has_?more|more|end_?cursor)$/i;
const LAST_KEY = /^(is_?last|last_?page|is_?last_?page)$/i; // false means more exists
const TOTAL_KEY = /total|count$/i;
const SMALL = 2, BIGGER = 6;

/** Every list reachable through object keys, with its JSON Pointer. */
function lists(x: Json, at = ""): [string, Json[]][] {
  if (Array.isArray(x)) return [[at, x]];
  if (isObject(x)) return Object.entries(x).flatMap(([k, v]) => lists(v, `${at}/${k}`));
  return [];
}

function itemsAt(payload: Json, where: string | null): string[] {
  if (where === null) return [];
  const hit = lists(payload).find(([p]) => p === where);
  return hit ? hit[1].map((i) => JSON.stringify(i)) : [];
}

/** Whether a next marker is set, and the largest number stored under a total-like key. */
function markers(payload: Json): { next: boolean; total: number | null } {
  let next = false, total: number | null = null;
  for (const d of walk(payload)) {
    for (const [k, v] of Object.entries(d)) {
      if (LAST_KEY.test(k) && v === false) next = true;
      if (NEXT_KEY.test(k) && v !== null && v !== "" && v !== false && !(Array.isArray(v) && !v.length)) next = true;
      if (TOTAL_KEY.test(k) && Number.isInteger(v)) total = Math.max(total ?? 0, v);
    }
  }
  return { next, total };
}

function nextToken(payload: Json): Json {
  for (const d of walk(payload)) {
    for (const [k, v] of Object.entries(d)) if (/^(next_?(cursor|token|page_?token)?|end_?cursor|cursor)$/i.test(k) && (typeof v === "string" || typeof v === "number") && v !== "") return v;
  }
  return null;
}

async function probe(s: Session, name: string, args: Json): Promise<{ outcome: string; payload: Json; bytes: number; seconds: number }> {
  const reply = await s.callTool(name, args, { retries: 0 });
  return { outcome: judge(reply, "limit", "(none)", []).outcome, payload: payloadOf(resultOf(reply)), bytes: reply.bytes, seconds: reply.seconds };
}

export async function run(target: Target, opts: { endpoint?: string; date?: string; only?: string; log?: (l: string) => void } = {}): Promise<Json[]> {
  const endpoint = opts.endpoint ?? "main";
  const date = opts.date ?? TODAY;
  const log = opts.log ?? console.log;
  const file = path.join(target.dataDir(date, ["pagination", endpoint]), "pagination.jsonl");
  const done = new Set(readJsonl(file).map((r) => r.tool));
  const base = smoke.baselines(target, endpoint, date);
  await Session.use(target, endpoint, async (s) => {
    for (const tool of [...(await s.tools())].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = tool.name;
      const [props] = js.properties(tool.inputSchema ?? {});
      const size = Object.keys(props).find((k) => SIZE_PARAM.test(k));
      if (!size || done.has(name) || (opts.only && !name.includes(opts.only))) continue;
      const cont = Object.keys(props).find((k) => CONT.test(k)) ?? null;
      const maximum: number | null = [...js.variants(props[size], tool.inputSchema)].find((v) => typeof v.maximum === "number")?.maximum ?? null;
      const rec: Json = { tool: name, size_parameter: size, continue_parameter: cont, declared_maximum: maximum };
      const saved = base.get(name);
      if (!target.policy.decide(tool)[0]) rec.left_out = "the policy does not allow calling it";
      else if (saved?.arguments_redacted) rec.left_out = "its smoke arguments are redacted";
      else if (!(saved?.status === "ok" && isObject(saved.arguments))) rec.left_out = "no answering smoke call to start from";
      try {
        if (!rec.left_out) {
          const args = Object.fromEntries(Object.entries(saved.arguments).filter(([k]) => k !== size && k !== cont));
          const B = await probe(s, name, { ...args, [size]: BIGGER });
          const found = B.outcome.startsWith("accepted") ? lists(B.payload).sort((x, y) => y[1].length - x[1].length) : [];
          const where = found.length && found[0]![1].length ? found[0]![0] : null;
          const itemsB = itemsAt(B.payload, where);
          Object.assign(rec, { bigger_outcome: B.outcome, bigger_count: itemsB.length, bigger_bytes: B.bytes });
          if (itemsB.length <= SMALL) {
            rec.left_out = "fewer than three items exist, so paging cannot be seen";
          } else {
            const A = await probe(s, name, { ...args, [size]: SMALL });
            const itemsA = itemsAt(A.payload, where);
            const m = markers(A.payload);
            Object.assign(rec, {
              small_outcome: A.outcome, small_count: itemsA.length, small_bytes: A.bytes,
              honours_size: itemsA.length <= SMALL && itemsB.length <= BIGGER,
              small_is_start_of_bigger: itemsA.length > 0 && itemsA.every((x, i) => x === itemsB[i]),
              says_more: m.next ? "next marker" : m.total !== null && m.total > itemsA.length ? "total" : "nothing", total: m.total,
            });
            if (cont && itemsA.length === SMALL) {
              const kinds = js.typesOf(props[cont], tool.inputSchema);
              const numeric = kinds.has("integer") || kinds.has("number");
              const low = cont.toLowerCase();
              const value = ["offset", "skip", "start", "startat", "start_at"].includes(low) && numeric ? SMALL : low === "page" && numeric ? 2 : kinds.has("string") || !kinds.size ? nextToken(A.payload) : null;
              if (value === null) {
                rec.next_page = "no way found to ask for it";
              } else {
                const C = await probe(s, name, { ...args, [size]: SMALL, [cont]: value });
                const itemsC = itemsAt(C.payload, where);
                rec.next_outcome = C.outcome;
                rec.next_page = !itemsC.length ? "empty or refused"
                  : itemsC.every((x, i) => x === itemsB[SMALL + i]) ? "continues"
                  : itemsC.every((x, i) => x === itemsA[i]) ? "repeats the first page"
                  : itemsC.some((x) => itemsA.includes(x)) ? "overlaps the first page" : "different items, not the next ones of the bigger page";
              }
            }
            const D = await probe(s, name, args);
            Object.assign(rec, { default_outcome: D.outcome, default_count: itemsAt(D.payload, where).length, default_bytes: D.bytes, default_seconds: D.seconds });
            const over = maximum ? maximum + 1 : 1000;
            const E = await probe(s, name, { ...args, [size]: over });
            const nE = itemsAt(E.payload, where).length;
            Object.assign(rec, {
              over_asked: over, over_outcome: E.outcome, over_count: nE, over_bytes: E.bytes, over_seconds: E.seconds,
              over_result: REFUSED.includes(E.outcome) ? "refused" : E.outcome === "no_answer" ? "no answer" : nE >= over ? "returned all it asked for"
                : markers(E.payload).next ? "returned fewer and says more exists" : "returned fewer without saying whether that is everything",
            });
          }
        }
      } catch (e) {
        if (!(e instanceof PolicyDenied)) throw e;
        rec.left_out = e.message;
      }
      appendJsonl(file, rec);
      log(`${name.padEnd(44)} ${rec.left_out ?? `size ${rec.honours_size ? "kept" : "IGNORED"}, more: ${rec.says_more}, next: ${rec.next_page ?? "-"}, over ${rec.over_asked}: ${rec.over_result}`}`);
    }
  });
  return readJsonl(file);
}

export function findings(rows: Json[]): Finding[] {
  const out: Finding[] = [];
  for (const r of rows) {
    if (r.left_out) continue;
    if (!r.honours_size) {
      // say which request came back too long: the small one, the bigger one, or both
      const over = [[SMALL, r.small_count], [BIGGER, r.bigger_count]].filter(([asked, got]) => got > asked).map(([asked, got]) => `a page size of ${asked} returned ${got} items`);
      out.push(finding("pagination-size-ignored", "warning", "dynamic", `${(over.join(", and ") || "A page came back longer than asked").replace(/^a/, "A")}.`, r.tool));
    }
    if (r.says_more === "nothing" && r.small_count === SMALL && r.bigger_count > SMALL) out.push(finding("pagination-silent-truncation", "warning", "dynamic", "A cut-off page carries neither a next marker nor a total, so a full page cannot be told from the whole list.", r.tool));
    if (["repeats the first page", "overlaps the first page"].includes(r.next_page)) out.push(finding("pagination-continuation-broken", "error", "dynamic", `Asking for the second page ${r.next_page}.`, r.tool));
    if (r.continue_parameter === null && r.says_more !== "nothing") out.push(finding("pagination-no-continuation", "note", "dynamic", "The answer says more exists and the tool has no parameter to continue with; the size is a cap.", r.tool));
    if (String(r.over_result ?? "").startsWith("returned fewer without")) out.push(finding("pagination-oversize-cut-silently", "note", "dynamic", `A request for ${r.over_asked} items was cut down without a word.`, r.tool));
    if (r.over_result === "returned all it asked for" && (r.over_bytes ?? 0) > 1024 * 1024) out.push(finding("pagination-oversize-unbounded", "warning", "dynamic", `A request for ${r.over_asked} items returned ${Math.round(r.over_bytes / 1024)} KB.`, r.tool));
  }
  return out;
}
