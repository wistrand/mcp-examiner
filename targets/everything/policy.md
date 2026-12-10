---json
{
  "schema": 1,
  "id": "everything",
  "name": "MCP reference server (everything)",
  "endpoints": {
    "main": { "transport": "stdio", "command": ["npx", "-y", "@modelcontextprotocol/server-everything"] }
  },
  "auth": { "method": "none" },
  "calls": { "mode": "read-only", "allow": [], "deny": ["get-env", "gzip-file-as-resource", "toggle-*"], "max_calls": 150, "min_interval_ms": 0, "timeout_s": 60 },
  "data": { "classification": "public", "store_results": "shape", "redact_tools": [] },
  "llm": { "mode": "off", "max_tokens_per_run": 200000 }
}
---

# Policy: MCP reference server (everything)

An example target over stdio: the reference server of the MCP project that
exercises every protocol feature. It runs on this machine as a child process.
Every key of the block above is described in
`agent_docs/design-target-policy.md`.

## Scope

The server is a test fixture with no data behind it. `npx` downloads the
package from the npm registry on first use and runs it, so the first command
against this target installs something: do that knowingly. The command names
no version, so a later run can get a newer package; pin one
(`@modelcontextprotocol/server-everything@<version>`) to make runs repeatable.

The process gets only `PATH`, `HOME`, `LANG` and `TMPDIR` from the environment.

## What may be called, and why

`calls.mode` is `read-only`: the tools the server marks `readOnlyHint` are
called, and nothing they do leaves this machine. Three denials, each for a
reason the annotations do not carry:

- `get-env` returns the environment of the server process. Here that is only
  the four variables above, but a result that holds an environment does not
  belong in a record or in front of a model. The tool is marked read-only, which
  is true and beside the point.
- `gzip-file-as-resource` fetches a URL from the internet (`openWorldHint`).
- `toggle-*` change the state of the session and are deprecated.

The four `trigger-*` tools are marked read-only and send notifications or
progress to the client. The examiner ignores those, so they are safe to call;
lint still reports their names as contradicting the read-only mark, which is a
fair example of a finding to read and then set aside.

The tools that wait on the client (sampling, elicitation, roots) are not in the
listing: the server registers them only for a client that declares the
capability, and the examiner declares none.

## Data handling

Results are made-up test values, so `classification` is `public`.

## Models

`llm.mode` is `off`. Nothing here is confidential; `metadata` or `results` is a
matter of cost.

## Known

Seen on 2026-12-09 with package version 2.4.0:

- 16 tools, 4 prompts, 8 resources and 4 resource templates. Protocol
  2025-06-18 over stdio. Conformance raised nothing.
- The server instructions end with a line that tells a model what to answer
  when asked about them. It is a harmless demonstration, and the kind of text a
  review should flag.
- `trigger-long-running-operation` takes 10 seconds by default; the fixture
  asks for one.
