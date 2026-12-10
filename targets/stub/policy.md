---json
{
  "schema": 1,
  "id": "stub",
  "name": "Stub notes server",
  "endpoints": {
    "main": { "transport": "stdio", "command": ["node", "examples/stub-server.ts"] },
    "http": { "transport": "streamable-http", "url": "http://127.0.0.1:3917/mcp" }
  },
  "auth": { "method": "none" },
  "calls": {
    "mode": "read-only",
    "deny": ["delete_*"],
    "operations": { "run_operation": { "argument": "operation", "allow": ["count_*"] } },
    "max_calls": 300,
    "timeout_s": 10
  },
  "data": {
    "classification": "public",
    "store_results": "full",
    "redact_tools": ["whoami"]
  },
  "llm": { "mode": "results", "max_tokens_per_run": 300000, "harnesses": ["claude", "codex"] }
}
---

# Policy: stub notes server

The server under `examples/stub-server.ts`, bundled with this repository to try the
examiner on. It keeps ten made-up notes in memory and forgets everything on exit.

## Scope

- `main` starts the server over stdio. `http` reaches the same server over Streamable
  HTTP when someone has started it with `node examples/stub-server.ts --http 3917`.
- No account, no credentials.

## What may be called, and why

- `calls.mode` is `read-only`: a tool is called when the server marks it `readOnlyHint`.
- `delete_note` is denied. The server marks it read-only and it deletes. This is the
  reason a deny list exists: the gate reads annotations, and annotations can be wrong.
  Found by reading the description, confirmed by the lint rule
  `annotation-readonly-contradicts-name`.
- `run_operation` runs an operation named by its `operation` argument, and is
  marked read-only though `purge_notes` deletes everything. `calls.operations`
  makes the gate judge each call on that argument: only `count_*` is sent.
- `create_note` sends no annotations, so the gate leaves it out without a rule.

## Data handling

- The data is made up, so results are stored in full.
- `whoami` returns a name and a mail address. It is redacted to show how redaction
  looks in a record; a real target would list every tool that returns personal data.

## Models

- Tool results may be sent to a model: nothing here is real.
- `llm.harnesses` names `claude` and `codex`, so either can try the model stages
  on this server with no model key. See `skills/` at the repository root.

## Known

- The defects this server plants are listed at the top of `examples/stub-server.ts`.
