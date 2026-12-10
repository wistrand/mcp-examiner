# Design: target policy

`targets/<id>/policy.md` has two parts. The front matter between `---json` and
`---` is parsed by `Policy` in `src/target.ts` and enforced. The markdown below it
is for readers: the reason for each setting.

Why JSON front matter: Node has no built-in YAML or TOML parser and the project
has no runtime dependency.

Why a policy at all: the same examiner is pointed at a test server and at a
production system with customer data. What is safe differs per server and is a
decision of the server's owner, so it is written down per target and enforced in
one place (see the gate in [architecture.md](architecture.md)).

## Keys

Parsing and defaults are in the `Policy` constructor; that code is authoritative.

| Key                                                 | Values                                             | Default            | Effect                                                                                                                |
|-----------------------------------------------------|----------------------------------------------------|--------------------|-----------------------------------------------------------------------------------------------------------------------|
| `schema`                                            | `1`                                                | required           | format version                                                                                                        |
| `id`                                                | directory name                                     | required           | must equal the directory                                                                                              |
| `name`                                              | text                                               | `id`               | shown in reports                                                                                                      |
| `protocol_version`                                  | MCP version                                        | client's           | version asked for in `initialize`                                                                                     |
| `endpoints.<name>.transport`                        | `stdio`, `streamable-http`                         | required           |                                                                                                                       |
| `endpoints.<name>.url`                              | URL                                                |                    | for `streamable-http`; https unless loopback                                                                          |
| `endpoints.<name>.command`                          | list of strings                                    |                    | for `stdio`; run from the repository root with only PATH, HOME, LANG, TMPDIR and `env`                                |
| `endpoints.<name>.env`                              | variable name to value                             | none               | set for a stdio server; `$env:NAME` takes the value from the environment                                              |
| `endpoints.<name>.headers_env`                      | header name to variable name                       | none               | extra HTTP headers, values from the environment                                                                       |
| `endpoints.<name>.login`                            | `own`                                              | shared             | the endpoint has its own OAuth login, apart from `auth.endpoint`; for an endpoint behind another authorization server |
| `endpoints.<name>.scopes`                           | list of scopes                                     | `auth.scopes`      | scopes asked for at that login                                                                                        |
| `auth.method`                                       | `none`, `bearer`, `oauth`                          | `none`             |                                                                                                                       |
| `auth.token_env`                                    | variable name                                      |                    | for `bearer`                                                                                                          |
| `auth.client_id`                                    | client id                                          | register a client  | for `oauth`: a public client the authorization server already knows; no secret is sent, `--new-client` is refused     |
| `auth.callback_port`                                | port, 1024 to 65535                                | see code           | for `oauth`: the local port of the redirect address; `--port` wins for a run                                          |
| `auth.redirect_uri`                                 | loopback address                                   | from the port      | for `oauth`: the whole redirect address when it is not `/callback` on 127.0.0.1; it sets the port, `--port` cannot    |
| `auth.client_name`, `auth.scopes`, `auth.endpoint`  |                                                    |                    | for `oauth`: registration name, scopes, endpoint to discover from                                                     |
| `calls.mode`                                        | `none`, `read-only`, `listed`                      | `none`             | which tools may be called                                                                                             |
| `calls.allow`, `calls.deny`                         | lists of globs on tool names                       | empty              |                                                                                                                       |
| `calls.operations.<tool glob>`                      | `{argument, allow, deny}`                          | none               | a dispatch tool: each call judged on the named argument                                                               |
| `calls.max_calls`                                   | integer                                            | see code           | per session                                                                                                           |
| `calls.min_interval_ms`                             | integer                                            | 0                  | spacing between calls                                                                                                 |
| `calls.timeout_s`                                   | number                                             | see code           | per call                                                                                                              |
| `data.classification`                               | `public`, `internal`, `confidential`, `restricted` | `restricted`       | recorded; printed in the report                                                                                       |
| `data.store_results`                                | `full`, `redacted`, `shape`                        | `shape`            | what a record keeps of a result                                                                                       |
| `data.redact_tools`                                 | list of globs                                      | empty              | tools whose results and arguments are always redacted                                                                 |
| `llm.mode`                                          | `off`, `metadata`, `results`                       | `off`              | what may be sent to a model                                                                                           |
| `llm.base_url`                                      | URL                                                | none               | when set, the only model endpoint allowed                                                                             |
| `llm.api_key_env`                                   | name of an environment variable                    | none               | when set, the only place the model key is read from                                                                   |
| `llm.model`                                         | model id                                           | none               | the model when the run names none                                                                                     |
| `llm.api`                                           | `chat-completions`, `responses`                    | `chat-completions` | the wire format; `responses` posts to `<base_url>/responses`                                                          |
| `llm.headers`                                       | object: header name to value                       | empty              | extra headers on every model request; `"$env:NAME"` reads a variable                                                  |
| `llm.params`                                        | object: body field to value                        | empty              | extra fields on every model request body; `--param` wins for a run                                                    |
| `llm.max_tokens_per_run`                            | integer                                            | see code           | a run stops when it is spent                                                                                          |
| `llm.harnesses`                                     | list of harness names                              | empty              | the agent harnesses that may drive a model stage; none when absent                                                    |
| `output.dir`                                        | path                                               | `out/<id>/`        | where this target's output goes; `--out` and `MCPE_OUT` win                                                           |
| `output.snapshots`, `output.data`, `output.reports` | path                                               | the key's name     | the three parts, relative to the output directory or absolute                                                         |

An unknown key is an error. A secret is never a value in this file; the policy
names the environment variable that holds it.

Globs: `*` is any run of characters, `?` is one, case is ignored, and there are
no character classes. A pattern that cannot match is silent, so check a new deny
pattern with `./mcp-examiner policy <target>` against a snapshot.

## Gate decision order

`Policy.decide(tool)` returns `[allowed, reason]`:

1. `calls.deny` matches: no.
2. `calls.mode` is `none`: no.
3. `calls.allow` matches: yes.
4. `calls.mode` is `listed`: no.
5. `calls.mode` is `read-only`: yes when `readOnlyHint` is true and
   `destructiveHint` is not true.

The reason string is stored in every smoke record and tallied in the report.

## Dispatch tools

Some servers list a few generic tools that each run one of many operations, chosen
by an argument (`execute(name, inputs)`). A name and an annotation say nothing
about such a call. `calls.operations` names the tool (a glob), the selecting
argument, and allow and deny globs on that argument's value.

`Policy.decideCall(tool, args)` is what the gate uses:

1. `decide(tool)` must allow the tool.
2. For a tool with no `calls.operations` entry, that is the answer.
3. The selecting argument must be non-empty text, else no.
4. The entry's `deny` matches the value: no.
5. The entry's `allow` matches the value: yes. Otherwise no.

An entry with an empty `allow` sends nothing. `decide(tool)` alone still answers
"would this tool ever be called" for listings and reports, with the reason marked
"each call judged by calls.operations". Smoke calls a dispatch tool only through
fixtures (give each an `id`); negative testing leaves out mistakes the gate refuses.

Why `read-only` trusts an annotation: it is the only machine-readable signal, and
MCP's default for a missing `readOnlyHint` is false, so an unannotated tool is not
called. The annotation can still be wrong. Two checks look for that: the lint rule
`annotation-readonly-contradicts-name` and the model review's effect judgement.
Both feed `calls.deny`, which a person edits.

## Model settings

The policy says what may leave and where to. `llm.base_url` pins the endpoint:
`MCPE_LLM_BASE_URL` pointing elsewhere stops the run. `llm.api_key_env` names the
environment variable that holds the key for that endpoint. When it is set, the
key is read from that variable only, with no fallback to `MCPE_LLM_API_KEY` or
`OPENROUTER_API_KEY`, so a key of one provider is never sent to another. For
the same reason `llm.api_key_env`, and a header read from the environment,
require `llm.base_url`: without the pin the key would follow
`MCPE_LLM_BASE_URL` or the default endpoint. The policy holds the name, never
the key.

`llm.harnesses` names the agent harnesses (a coding agent's command line) that
may do a model stage on their own model: fill in the review worksheet, or solve
eval tasks through `serve`. `harness.permit` in `src/harness.ts` checks the name
and `llm.mode` before anything is shown. The key accepts the harness together
with whatever model provider it is set up for; the examiner does not ask where
the harness sends its requests, and `llm.base_url` does not apply to it. The
name is what the caller passes as `--harness`. Nothing can verify it, so the key
states an intent, as `readOnlyHint` does. It is independent of the endpoint
keys: a target can allow a model endpoint, harnesses, both or neither.

`llm.max_tokens_per_run` caps the whole run, over every model client it makes
(an eval with a judge has two). Like the limits under `calls`, it must be a
number: anything else is an error, because a limit that is not a number caps
nothing.

`llm.headers` adds request headers a gateway asks for, such as a routing or
category header. A value is sent as written, or read from the environment when
it is `"$env:NAME"`; use that form for anything secret. `Authorization` and
`Content-Type` cannot be set there.

`llm.api` picks the wire format. Some models reason and call tools in one
request only through the Responses API; `eval` needs both, so such a model
needs `responses`. Nothing is stored at the endpoint: the model's reasoning
between turns travels encrypted in the next request.

`llm.params` adds fields to the request body that an endpoint or a model needs,
such as a reasoning setting. `--param name=value` sets one for a single run. The
fields a stage owns (`model`, `messages`, `tools`, `response_format`) cannot be
set there.

`llm.model` is a default and not a limit: `--model` and `MCPE_MODEL` win,
because the same target is reviewed with several models.

## Storage

`Policy.storage(toolName)` returns the mode and whether the tool is in
`redact_tools`. See [design-data.md](design-data.md) for what each mode keeps.
