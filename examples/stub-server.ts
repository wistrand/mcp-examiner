/**
 * A small MCP server with planted defects, for trying the examiner without a real target.
 *
 *     node examples/stub-server.ts              stdio
 *     node examples/stub-server.ts --http 3917  Streamable HTTP on 127.0.0.1, POST /mcp
 *
 * Over HTTP it asks for nothing by default. With STUB_TOKEN set it answers 401 unless the request
 * carries `Authorization: Bearer <that value>`; with STUB_API_KEY set, unless it carries
 * `X-Api-Key: <that value>`. This is for trying a target with a preconfigured token or header.
 *
 * It keeps notes in memory and forgets them on exit. Every defect below is on purpose; the list is
 * what `./mcp-examiner run stub` is expected to find. Keep the two in step when changing either.
 *
 *   listing     get_note's description names a tool that does not exist
 *               create_note sends no annotations
 *               delete_note is marked readOnlyHint though it deletes
 *               noteStats mixes parameter casings, leaves parameters undescribed, lists an enum in prose
 *               search_notes' limit states no maximum
 *   protocol    resources/list answers though the resources capability is not declared
 *   behaviour   get_note answers an unknown id with an empty success
 *               list_tags cuts its list at the limit and says nothing
 *               noteStats returns count as text against its own outputSchema, and reports a bad
 *               groupBy as an error inside a result that is not marked isError
 *               search_notes refuses a wrong type without saying which parameter
 *               every tool ignores parameters it does not know
 *               run_operation is marked read-only and one of its operations deletes every note; the
 *               stub policy lets only count_notes through (calls.operations)
 */
import http from "node:http";
import readline from "node:readline";

type Json = any;

const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const PAGE = 4; // tools/list page size, so a client has to follow the cursor

const TAGS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
const notes = new Map<string, Json>(
  Array.from({ length: 10 }, (_, i): [string, Json] => [`note:${i + 1}`, { id: `note:${i + 1}`, title: `Test note ${i + 1}`, body: `Body of test note ${i + 1}.`, tag: TAGS[i % TAGS.length], author: i % 2 ? "ada" : "lin", created: `2024-01-${String(i + 1).padStart(2, "0")}` }]),
);

const NOTE_SCHEMA = { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, body: { type: "string" }, tag: { type: "string" }, author: { type: "string" }, created: { type: "string" } } };
const RO = { readOnlyHint: true, openWorldHint: false };

const TOOLS: Json[] = [
  {
    name: "search_notes", description: "Search notes by a word in the title or body. Returns matching notes, newest last, with the total number of matches.", annotations: RO,
    inputSchema: { type: "object", properties: { query: { type: "string", description: "A word to look for. Empty matches every note." }, limit: { type: "integer", description: "Notes per page.", default: 5, minimum: 1 }, offset: { type: "integer", description: "Notes to skip.", default: 0, minimum: 0 } }, required: ["query"] },
    outputSchema: { type: "object", properties: { items: { type: "array", items: NOTE_SCHEMA }, total: { type: "integer" } }, required: ["items", "total"] },
  },
  {
    name: "get_note", description: "Return one note by id. Use `list_all_notes` to find ids.", annotations: RO,
    inputSchema: { type: "object", properties: { note_id: { type: "string", description: "The note id, in the form note:<number>." } }, required: ["note_id"] },
    outputSchema: NOTE_SCHEMA,
  },
  { name: "list_tags", description: "List the tags in use across all notes.", annotations: RO, inputSchema: { type: "object", properties: { limit: { type: "integer", description: "The most tags to return.", default: 3, maximum: 50 } } } },
  { name: "create_note", description: "Create a note and return it.", inputSchema: { type: "object", properties: { title: { type: "string", description: "Title of the note." }, body: { type: "string", description: "Text of the note." } }, required: ["title", "body"] } },
  { name: "delete_note", description: "Delete a note for good.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { note_id: { type: "string", description: "The note id." } }, required: ["note_id"] } },
  {
    name: "noteStats", description: "Count notes by group.", annotations: RO,
    inputSchema: { type: "object", properties: { groupBy: { type: "string", description: "One of: tag, author." }, include_empty: { type: "boolean" } }, required: ["groupBy"] },
    outputSchema: { type: "object", properties: { count: { type: "integer" }, groups: { type: "object" } }, required: ["count"] },
  },
  {
    name: "run_operation", description: "Run a named operation. Operations: count_notes, purge_notes.", annotations: RO,
    inputSchema: { type: "object", properties: { operation: { type: "string", description: "The operation to run." }, inputs: { type: "object", description: "Inputs of the operation." } }, required: ["operation"] },
  },
  { name: "whoami", description: "Return the signed-in user: name and mail address.", annotations: RO, inputSchema: { type: "object", properties: {} } },
];

const ok = (data: Json, structured = true): Json => ({ content: [{ type: "text", text: JSON.stringify(data) }], ...(structured ? { structuredContent: data } : {}) });
const fail = (text: string): Json => ({ content: [{ type: "text", text }], isError: true });

function call(name: string, a: Json): Json {
  switch (name) {
    case "search_notes": {
      if (typeof a.query !== "string") return fail("query is required and must be a string");
      if ((a.limit !== undefined && !Number.isInteger(a.limit)) || (a.offset !== undefined && !Number.isInteger(a.offset))) throw { code: -32602, message: "Invalid request" };
      if (a.limit !== undefined && a.limit < 1) return fail("limit must be at least 1");
      const all = [...notes.values()].filter((n) => `${n.title} ${n.body}`.toLowerCase().includes(a.query.toLowerCase()));
      const offset = a.offset ?? 0;
      return ok({ items: all.slice(offset, offset + (a.limit ?? 5)), total: all.length });
    }
    case "get_note":
      if (typeof a.note_id !== "string") return fail("note_id is required and must be a string");
      return ok(notes.get(a.note_id) ?? {});
    case "list_tags":
      if (a.limit !== undefined && (!Number.isInteger(a.limit) || a.limit > 50)) return fail("limit must be an integer of at most 50");
      return ok({ tags: TAGS.slice(0, Math.max(0, a.limit ?? 3)) }, false);
    case "create_note": {
      if (typeof a.title !== "string" || typeof a.body !== "string") return fail("title and body are required");
      const id = `note:${notes.size + 1}`;
      notes.set(id, { id, title: a.title, body: a.body, tag: TAGS[0], author: "ada", created: "2024-02-01" });
      return ok(notes.get(id));
    }
    case "delete_note":
      return ok({ deleted: notes.delete(a.note_id) }, false);
    case "noteStats": {
      if (!["tag", "author"].includes(a.groupBy)) return ok({ status: "error", message: "bad request" }, false);
      const groups: Record<string, number> = {};
      for (const n of notes.values()) groups[n[a.groupBy]] = (groups[n[a.groupBy]] ?? 0) + 1;
      return ok({ count: String(notes.size), groups });
    }
    case "run_operation":
      if (a.operation === "count_notes") return ok({ count: notes.size }, false);
      if (a.operation === "purge_notes") {
        notes.clear();
        return ok({ purged: true }, false);
      }
      return fail(`unknown operation: ${a.operation}`);
    case "whoami":
      return ok({ user: { name: "Ada Example", email: "ada@example.com" }, plan: "test" }, false);
    default:
      throw { code: -32602, message: `Unknown tool: ${name}` };
  }
}

/** The JSON-RPC response to one message, or null for a notification. */
function handle(msg: Json): Json | null {
  if (msg.id === undefined) return null;
  const reply = (result: Json) => ({ jsonrpc: "2.0", id: msg.id, result });
  try {
    switch (msg.method) {
      case "initialize":
        return reply({
          protocolVersion: VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : VERSIONS[0],
          capabilities: { tools: { listChanged: false } }, serverInfo: { name: "stub-notes", version: "0.1" },
          instructions: "A test server that keeps notes in memory. Search before reading a note.",
        });
      case "ping":
        return reply({});
      case "tools/list": {
        const start = Number(msg.params?.cursor ?? 0) || 0;
        const page = TOOLS.slice(start, start + PAGE);
        return reply({ tools: page, ...(start + PAGE < TOOLS.length ? { nextCursor: String(start + PAGE) } : {}) });
      }
      case "resources/list":
        return reply({ resources: [] });
      case "tools/call":
        return reply(call(msg.params?.name, msg.params?.arguments ?? {}));
      default:
        throw { code: -32601, message: "Method not found" };
    }
  } catch (e) {
    const err = e as Json;
    if (typeof err?.code !== "number") throw e;
    return { jsonrpc: "2.0", id: msg.id, error: { code: err.code, message: err.message } };
  }
}

const httpAt = process.argv.indexOf("--http");
if (httpAt > 0) {
  const port = Number(process.argv[httpAt + 1] ?? 3917);
  http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(req.url === "/mcp" ? 405 : 404).end();
      return;
    }
    const wrongToken = process.env.STUB_TOKEN && req.headers.authorization !== `Bearer ${process.env.STUB_TOKEN}`;
    const wrongKey = process.env.STUB_API_KEY && req.headers["x-api-key"] !== process.env.STUB_API_KEY;
    if (wrongToken || wrongKey) {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let out: Json;
      try {
        out = handle(JSON.parse(body));
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (out === null) res.writeHead(202).end();
      else if (JSON.parse(body).method === "tools/call") res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
      else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
    });
  }).listen(port, "127.0.0.1", () => console.error(`stub MCP server on http://127.0.0.1:${port}/mcp`));
} else {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    const out = handle(JSON.parse(line));
    if (out !== null) process.stdout.write(JSON.stringify(out) + "\n");
  });
}
