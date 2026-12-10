---json
{
  "schema": 1,
  "id": "aws-knowledge",
  "name": "AWS Knowledge MCP server",
  "endpoints": {
    "main": { "transport": "streamable-http", "url": "https://knowledge-mcp.global.api.aws" }
  },
  "auth": { "method": "none" },
  "calls": { "mode": "none", "allow": [], "deny": [], "max_calls": 30, "min_interval_ms": 1000, "timeout_s": 60 },
  "data": { "classification": "public", "store_results": "shape", "redact_tools": [] },
  "llm": { "mode": "off", "max_tokens_per_run": 200000 }
}
---

# Policy: AWS Knowledge MCP server

An example target: a public server that needs no login. The block above is
enforced by the examiner; every key is described in
`agent_docs/design-target-policy.md`.

## Scope

The server is run by AWS and serves its public documentation and region data. It is someone else's production service. Nobody there
agreed to an analysis, so this policy asks for no more than any client does when
it connects: the listing and the protocol methods.

## What may be called, and why

`calls.mode` is `none`. `snapshot`, `lint`, `conformance` and `style` call no
tool, and they are what this example is for.

The listing has five tools, all marked read-only: documentation search and
read, a region list, regional availability and a skill lookup. To try the dynamic stages yourself, set
`calls.mode` to `read-only` in your own copy. Keep `max_calls` low and
`min_interval_ms` at a second or more: negative testing sends several wrong
calls per tool, and this is a shared public service. Do not run `monitor` for
long against it.

## Data handling

Results are public documentation, so `classification` is `public`.
`store_results` stays `shape`; nothing needs more.

## Models

`llm.mode` is `off`. The listing is public, so `metadata` is a matter of cost
and not of confidentiality. `review --worksheet` needs no model.

## Known

Seen on 2026-12-09:

- Streamable HTTP, no login. No server instructions, no prompts, no resources.
- Tool names carry the prefix `aws___`, with three underscores.
- Conformance raised three warnings: two list methods are served without the
  capability being declared, and an unknown method is not answered with -32601.
- Four descriptions point to tool names without the prefix, which lint reports
  as tools that are not listed.
