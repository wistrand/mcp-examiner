# Architecture

## Flow of a run

```
targets/<id>/policy.md ──> Policy ──┐
targets/<id>/skills/   ──> Skills   │
                                    v
            stage.run() ──> Session.request() ──gate──> transport ──> MCP server
                 │
                 v
   out/<id>/data/<date>/<stage>/...    records
                 │
                 v
   stage.findings(records)  ──> report.collect() ──> out/<id>/reports/<endpoint>.<time>.html
```

- `Target` (`src/target.ts`) loads the policy and the skills, and `style.load`
  reads the optional `style.md`. Nothing else reads `targets/`.
- A stage opens a `Session` with `Session.use(target, endpoint, fn)`. The session
  runs `initialize`, sends `notifications/initialized`, and closes on return.
- `report.collect` reads the records of one date and calls each stage's `findings`.
  Style violations go to `violations`, never to `findings`.
  Findings are never stored as the source of truth; `findings.<endpoint>.json` in
  the data directory is a convenience copy written by `report.build`.
- `report.stages` says what ran and `report.steps` what to do next. Both are pure
  functions of the collected data and the policy; `build` renders them and the
  `report` command prints the steps. The reasons for the page's layout are in
  [design-analysis-levels.md](design-analysis-levels.md).

## The gate

`Session.request` in `src/client.ts` is the only path to a transport.

- Methods in `SAFE_METHODS` (lifecycle, ping, list methods) pass.
- `UNKNOWN_METHOD` passes: it is the conformance probe and cannot do anything.
- `tools/call` is judged by `Policy.decideCall` on the tool's entry in the live
  listing and the call's arguments. The live entry, not a snapshot, so a tool that
  changed its annotations is judged as it is now. The arguments, because a dispatch
  tool is judged on the operation it names (`calls.operations`).
  `UNKNOWN_TOOL` passes unless `calls.mode` is `none`.
- Everything else throws `PolicyDenied`.
- The session counts calls against `calls.max_calls` and spaces them by
  `calls.min_interval_ms`.

Why one choke point: a stage author cannot forget the policy, and a review of
"what can this tool do to a server" is a review of one function.

## Transports

- `streamable-http`: POST, reply as JSON or SSE, `Mcp-Session-Id` carried, one
  token refresh on 401.
- `stdio`: the command from the policy is spawned with a minimal environment plus
  the names in the endpoint's `env`. Requests from the server are answered with
  -32601; the examiner offers no client capabilities.

## Stage dependencies

- `lint`, `review`, `diff` read the newest snapshot.
- `negative` and `pagination` start from the arguments of an `ok` smoke record of
  the same date (`smoke.baselines`). No smoke run, nothing to mutate.
- `eval` needs tasks in a skill and `llm.mode` `results`.
- The rest are independent. `run` continues past a failed step.

## Vocabulary

Use these words in code, records and reports. They are the terms of the MCP
specification and of common testing practice; do not coin synonyms.

| Term                            | Meaning here                                                                         |
|---------------------------------|--------------------------------------------------------------------------------------|
| target                          | one MCP server under analysis, with its policy and skills                            |
| endpoint                        | one way to reach a target: a URL or a command                                        |
| listing                         | what `tools/list`, `prompts/list`, `resources/list` return                           |
| snapshot                        | a listing captured on a date                                                         |
| fingerprint                     | hash of a tool's description, schemas and annotations                                |
| annotations                     | MCP tool hints: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` |
| static analysis                 | checks on the listing alone                                                          |
| lint                            | rule-based static analysis                                                           |
| conformance                     | behaviour of protocol methods against the specification                              |
| dynamic analysis                | checks that call tools                                                               |
| smoke test                      | one valid call per tool                                                              |
| contract testing                | a result checked against the tool's `outputSchema`                                   |
| negative testing                | invalid input sent on purpose                                                        |
| fixture                         | a known-good call supplied by a skill                                                |
| baseline                        | the smoke call a later stage mutates                                                 |
| hidden error                    | a failure reported inside a result that is not marked `isError`                      |
| silent truncation               | a cut-off list with no sign that more exists                                         |
| tool poisoning                  | instructions to the model placed in a tool description                               |
| rug pull                        | a tool whose contract changes after it was approved; seen as a fingerprint change    |
| model review                    | a model judging the listing against a rubric (LLM-as-judge)                          |
| eval                            | a model solving tasks with the tools, graded                                         |
| task, trajectory, grader        | an eval question; the sequence of tool calls in a run; what scores the answer        |
| code-based / model-based grader | graded by a program; graded by a model                                               |
| tool selection accuracy         | share of runs whose first call was an expected tool                                  |
| task success rate               | share of graded runs that passed                                                     |
| finding                         | one rule on one tool or on the endpoint, with a severity                             |
| style violation                 | a tool departing from a rule of the target's style guide; has a requirement level    |
| likeness                        | how alike two tools read, 0 to 1, from descriptions and parameter names              |
| data classification             | `public`, `internal`, `confidential`, `restricted`                                   |
