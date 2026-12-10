# Gotchas

Traps met while analysing MCP servers and while building this tool. Each says what
goes wrong and what the code does about it.

## MCP servers

- **One `tools/list` is not the tool set.** Tools drop out of a listing and come
  back; some servers page the list. `Session.listAll` follows `nextCursor`;
  conformance lists twice; `monitor` watches over time.
- **A client's view is not the listing.** Agent hosts prefix tool names, cut long
  descriptions and drop `title` and annotations. Capture with `./mcp-examiner snapshot`,
  never from what a coding agent sees of its own tools.
- **Annotations are sparse and sometimes wrong.** Missing `readOnlyHint` means
  false by the specification, so the gate skips the tool. A wrong `true` is the
  dangerous case; see the gate order in [design-target-policy.md](design-target-policy.md).
- **Dispatch tools hide the tool set.** A server lists `discover` and
  `execute(name, inputs)` in place of hundreds of tools. Annotations and name
  patterns then describe nothing. Judge the selecting argument with
  `calls.operations`; a read-only annotation on such a tool is a claim about every
  operation behind it.
- **Failure inside success.** A result without `isError` whose payload says
  `{"error": ...}`, `"status": "error"`, `"success": false` or `"ok": false`. `hiddenError` in `src/client.ts` looks
  for it; it is a heuristic over key names and will miss other shapes.
- **Three error channels.** JSON-RPC error, result with `isError`, HTTP status.
  Servers mix them for the same kind of mistake. `classify` keeps them apart and
  negative testing records the channel.
- **Empty success for a wrong identifier.** The server answers `{}` or `[]` instead
  of "not found". An agent concludes the thing does not exist.
- **Unknown parameters are accepted without a word.** So is a parameter in the
  other casing, which means the intended filter was not applied.
- **Silent truncation.** A list cut at a limit with no total and no next marker.
- **Error messages leak internals**: stack traces, upstream URLs, internal ids.
  Hence `scrub`, and no messages at all under storage mode `shape`.
- **Descriptions reference tools that do not exist**, after a rename or from a
  shared template.
- **Enums live in prose.** "One of: a, b, c" in a description and a bare
  `type: string` in the schema. Synthesized arguments then miss.
- **Schema styles vary**: `$defs` and `definitions`, `anyOf` with `null` for
  optional, `type` as a list. `src/schema.ts` resolves these; it is a subset of
  JSON Schema, not a validator of all of it.
- **`structuredContent` and `content` can disagree.** `payloadOf` prefers
  `structuredContent`, then JSON parsed from a single text block.
- **Access tokens are short-lived.** A long run crosses an expiry. The HTTP
  transport refreshes once on 401; smoke stops when that fails so a rerun resumes.
- **Authorization discovery lags the specification.** Hosted servers still follow
  the 2025-03-26 revision: no protected resource metadata (RFC 9728), authorization
  server metadata at the MCP server's own origin. `auth.discover` falls back to the
  origin and conformance reports `auth-no-protected-resource-metadata`.
- **One account sees one view.** The listing and the data depend on the account's
  entitlements. Record which account in the policy's Scope section.
- **Names and schemas change between runs.** A fixture for a renamed tool is
  reported by `smoke.plan` as a problem, not silently dropped.

## Node type stripping

- Node removes types and does nothing else. Enums, parameter properties and
  namespaces are syntax errors at run time. `erasableSyntaxOnly` in `tsconfig.json`
  makes `tsc` reject them too.
- Imports need the `.ts` extension and `import type` for types; a type imported
  as a value fails at run time because the export does not exist.
- A type error does not stop a run. Only `npm run typecheck` finds them.
- No YAML or TOML parser in Node: the reason for JSON front matter and JSON fixtures.

## Model endpoints

- **The model that answers may not be the model asked for.** A router can
  substitute. `Llm.chat` records `served_by`; eval rows keep both.
- **`response_format` is not honoured everywhere.** `parseJson` takes the first
  JSON object from the text.
- **Function names are restricted** to letters, digits, `_` and `-`, 64 characters.
  `wireNames` in `src/evals.ts` maps MCP tool names to wire names and back.
- **The tool listing is re-sent on every turn.** For a large server this dominates
  eval cost; `--estimate` shows it.
- **Token usage can be missing** from a response. The budget then undercounts.

## Agent harnesses

Seen in another project that runs both harnesses headless, in 2026-08 and
2026-09. Confirm against the installed version before leaning on a detail.

- **Exit 0 is not a run.** A harness whose permission layer refuses every MCP
  call spends its tokens, calls nothing and exits 0. Count the records `serve`
  wrote, and read `tool_calls`.
- **Start it outside every project.** Claude Code keeps per-project MCP state,
  including servers disabled by name; a server given with `--mcp-config` can come
  up with no tools from a directory inside such a project. An empty directory
  also keeps the project's instruction files and `tasks.json` out of the run.
- **Codex approves MCP tools one by one**, in the user's config. A headless run
  that ignores the user's config has no approvals and refuses every call. Pass an
  approval per tool on the command line; `eval --harness` prints the tool names.
- **Codex starts an MCP server with only the environment it is given.** Without
  `PATH` the launcher cannot find `node`; without `HOME` a stored login is not
  found. `eval --harness` prints both as `env`.
- **A value on a command line is public** through the process list. Never pass a
  token that way; Codex takes its server's environment on the command line.
- **Codex writes to its home even when told to ignore the user's config**: a trust
  entry per directory. A private `CODEX_HOME` with `auth.json` linked into it
  keeps the user's own file as it was.
- **The harness inherits its user's settings.** A setting that turns on extended
  thinking changed run time several fold in that project. Name the model on the
  command line and record it with `--model`.
- **A bare tool name in Claude Code's `--allowedTools` allows that tool on every
  path.** A run started with `--tools Read,Write --allowedTools Read Write` in an
  empty directory read and wrote files elsewhere on the machine when its prompt
  asked (tried 2026-12-10, version 2.1.341). A harness that reads a listing or a
  result reads text the server wrote, so it gets no file tool: `--tools ""`.
- **Codex has no switch here that takes its shell away.** `-s read-only` stops
  writes and the network; reads stay. `-o FILE` gives the last message alone,
  where standard output carries more.
- **Codex gives an MCP server 10 s to start and a tool call 60 s.** `serve` lists
  the target's tools before it answers, and `examiner_answer` waits while a
  rubric is graded, so both limits are raised per server on the command line.
- **`--setting-sources project` keeps the operator's own instructions and hooks
  out of a Claude Code run** (tried: a global instruction that shapes every reply
  no longer applied, sign-in still worked). It is not used: the same switch drops
  a provider the operator set in their user settings, and the run would then go
  to another provider than the one they chose. The operator's settings stay part
  of the run.
- **A harness that exits before it reads its prompt closes the pipe.** Writing a
  long prompt to it then raises `EPIPE` on the stream, which ends the process
  unless the stream has an error handler.
- **A generated config names the launcher by absolute path.** A bare name depends
  on the harness's `PATH`, and one found there can be another build.

## This tool

- A stdio server is started with its working directory at the repository root and
  a minimal environment. A server that needs `HOME` or a key gets it only by being
  named in the endpoint's `env`.
- Negative testing sends calls that are wrong on purpose. On a server that bills
  per call or alerts on errors, lower `--max` or deny the tool.
- The stub server keeps state for the life of the process and each session over
  stdio starts a new process; over `--http` state persists between runs.
