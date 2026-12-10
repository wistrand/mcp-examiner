---json
{
  "schema": 1,
  "id": "TARGET_ID",
  "name": "TARGET_ID",
  "endpoints": {
    "main": { "transport": "streamable-http", "url": "https://example.invalid/mcp" }
  },
  "auth": { "method": "none" },
  "calls": { "mode": "none", "allow": [], "deny": [], "max_calls": 200, "min_interval_ms": 0, "timeout_s": 60 },
  "data": { "classification": "confidential", "store_results": "shape", "redact_tools": [] },
  "llm": { "mode": "off", "max_tokens_per_run": 200000 }
}
---

# Policy: TARGET_ID

The block above is enforced by the examiner. The text below is for the people and
agents who run it: write down why each setting is what it is. Every key is described
in `agent_docs/design-target-policy.md`.

## Scope

Who owns the server, who agreed to the analysis, which account or tenant is used,
and which environment (production, staging) each endpoint is.

## What may be called, and why

Start with `calls.mode` `none`: snapshot, lint and conformance need nothing more.
Move to `read-only` after reading the listing, and add to `calls.deny` every tool
that changes data or costs money whatever its annotations say.

## Data handling

What the results hold (personal data, customer data, secrets) and so why
`store_results` and `redact_tools` are set as they are.

## Models

Whether the listing (`metadata`) or tool results (`results`) may be sent to a model,
and to which provider (`llm.base_url` pins it). `llm.api_key_env` names the
environment variable holding that provider's key, `llm.model` a default model, and `llm.headers` extra headers a gateway asks for.

## Known

Facts about this server that a run should not rediscover: rate limits, maintenance
windows, tools known to be slow.
