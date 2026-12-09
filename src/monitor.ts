/**
 * Availability monitoring: poll tools/list and record what comes and goes.
 *
 * Each poll opens a session (initialize, tools/list) and closes it; no tool is called.
 *     out/<target>/data/<date>/monitor/<endpoint>/polls.jsonl    every poll: status, seconds, tool count
 *     out/<target>/data/<date>/monitor/<endpoint>/events.jsonl   changes only: tools added or removed, a tool whose
 *                                                            description, schema or annotations changed, a status change
 * A changed fingerprint on a tool that keeps its name is how a change of contract after approval shows up.
 */
import path from "node:path";
import { AuthError } from "./auth.ts";
import { Session, TransportError } from "./client.ts";
import { appendJsonl, finding, now, readJsonl, sleep } from "./records.ts";
import type { Finding } from "./records.ts";
import { fingerprint } from "./snapshot.ts";
import { TODAY } from "./target.ts";
import type { Target } from "./target.ts";

async function poll(target: Target, endpoint: string): Promise<{ status: string; seconds: number; tools: Record<string, string> | null; error?: string }> {
  const t0 = performance.now();
  const secs = () => Math.round(performance.now() - t0) / 1000;
  try {
    const tools = await Session.use(target, endpoint, (s) => s.tools());
    return { status: "ok", seconds: secs(), tools: Object.fromEntries(tools.map((t) => [t.name, fingerprint(t)])) };
  } catch (e) {
    if (!(e instanceof TransportError || e instanceof AuthError)) throw e;
    return { status: "error", seconds: secs(), tools: null, error: e.message.slice(0, 200) };
  }
}

export async function run(target: Target, opts: { endpoint?: string; intervalS?: number; hours?: number; polls?: number; log?: (l: string) => void } = {}): Promise<void> {
  const endpoint = opts.endpoint ?? "main";
  const log = opts.log ?? console.log;
  const dir = target.dataDir(TODAY, ["monitor", endpoint]);
  const interval = (opts.intervalS ?? 60) * 1000;
  const deadline = opts.hours ? Date.now() + opts.hours * 3_600_000 : null;
  let last: Record<string, string> | null = null;
  let lastStatus: string | null = null;
  for (let n = 1; ; n++) {
    const p = await poll(target, endpoint);
    const at = now();
    appendJsonl(path.join(dir, "polls.jsonl"), { at, status: p.status, seconds: p.seconds, tool_count: p.tools ? Object.keys(p.tools).length : null, error: p.error ?? null });
    const events: { event: string; tool?: string; from?: string; to?: string }[] = [];
    if (lastStatus !== null && p.status !== lastStatus) events.push({ event: "status", from: lastStatus, to: p.status });
    if (p.tools && last) {
      for (const name of Object.keys(last).sort()) if (!(name in p.tools)) events.push({ event: "tool_removed", tool: name });
      for (const name of Object.keys(p.tools).sort()) {
        if (!(name in last)) events.push({ event: "tool_added", tool: name });
        else if (p.tools[name] !== last[name]) events.push({ event: "tool_changed", tool: name });
      }
    }
    for (const e of events) {
      appendJsonl(path.join(dir, "events.jsonl"), { at, ...e });
      log(`${at}  ${e.event}  ${e.tool ?? e.to}`);
    }
    if (p.tools) last = p.tools;
    lastStatus = p.status;
    if ((opts.polls && n >= opts.polls) || (deadline && Date.now() + interval > deadline)) return;
    await sleep(interval);
  }
}

export function findings(target: Target, endpoint: string, date: string): Finding[] {
  const dir = target.dataDir(date, ["monitor", endpoint], false);
  const events = readJsonl(path.join(dir, "events.jsonl"));
  const polls = readJsonl(path.join(dir, "polls.jsonl"));
  const names = (kind: string) => new Set<string>(events.filter((e) => e.event === kind).map((e) => e.tool));
  const out: Finding[] = [];
  const back = [...names("tool_removed")].filter((t) => names("tool_added").has(t)).sort();
  if (back.length) out.push(finding("tools-list-flapping", "warning", "dynamic", `${back.length} tool(s) left the listing and came back during the watch. One tools/list is not the tool set.`, null, back.slice(0, 5)));
  for (const tool of [...names("tool_changed")].sort()) out.push(finding("tool-contract-changed-live", "warning", "dynamic", "The tool's description, schema or annotations changed while it was being watched.", tool));
  const failed = polls.filter((p) => p.status !== "ok").length;
  if (failed) out.push(finding("endpoint-unavailable", "note", "dynamic", `${failed} of ${polls.length} polls got no tool list.`));
  return out;
}
