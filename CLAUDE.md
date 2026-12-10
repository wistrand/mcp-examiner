# mcp-examiner

A generic examiner of MCP servers. The code under `src/` knows no server. Knowledge
of a server is data under `targets/<id>/`: `policy.md`, `skills/`, a brief
`README.md` for whoever runs it, and an optional `style.md`. A target that must stay out of the repository lives in
`targets-local/<id>/` with the same layout; git ignores that directory. All
output is under `out/`, which git ignores as a whole.

## Layout

| Path                       | Role                                                                          |
|----------------------------|-------------------------------------------------------------------------------|
| `src/cli.ts`               | commands; `STEPS` is the pipeline order                                       |
| `src/target.ts`            | `Policy` (parse, `decide`, `storage`), `Target`, skills, fixtures, tasks      |
| `src/client.ts`            | transports and `Session`; `Session.request` is the policy gate                |
| `src/auth.ts`              | OAuth discovery, login, refresh; state outside the repository                 |
| `src/snapshot.ts`          | capture, fingerprint, diff                                                    |
| `src/lint.ts`              | static rules (`RULES`), `likeness` of tool pairs, `surface`                   |
| `src/conformance.ts`       | protocol checks                                                               |
| `src/smoke.ts`             | one valid call per tool, contract check; baselines for the later stages       |
| `src/negative.ts`          | one mistake per call, outcome classes                                         |
| `src/pagination.ts`        | page size, continuation, oversize                                             |
| `src/monitor.ts`           | polls `tools/list`                                                            |
| `src/llm.ts`               | OpenAI-compatible chat completions by `fetch`                                 |
| `src/review.ts`            | model review of the listing, worksheet mode                                   |
| `src/evals.ts`             | agent loop over gated tools, graders                                          |
| `src/harness.ts`           | model stages by an agent harness: `permit`, `asModel`, `serve` (gated proxy)  |
| `src/rules.ts`             | `EXPLAIN`: per rule id a title, why it matters, what to change                |
| `src/style.ts`             | a target's `style.md`: generic checks driven by its rules                     |
| `src/report.ts`            | `collect` recomputes all findings; `stages`, `steps`; `build` writes the HTML |
| `src/pack.ts`              | `pack`: a zip of a target and its newest results, named as a clone has them   |
| `src/schema.ts`            | JSON Schema subset: resolve, synthesize arguments, validate                   |
| `src/records.ts`           | `Finding`, JSON and JSONL files, shape, redact, scrub                         |
| `examples/stub-server.ts`  | MCP server with planted defects; target `stub`                                |
| `skills/`                  | Agent Skills for a harness that drives the review or the eval                 |
| `test/`                    | `node:test` files: the gate, redaction, outcome classes, the stub's findings  |
| `targets/_template/`       | what `./mcp-examiner new <id>` copies                                         |
| `targets/microsoft-learn/` | example target: a public server, no login, no tool call allowed               |
| `targets/aws-knowledge/`   | a second example target of the same kind                                      |
| `targets/everything/`      | example target over stdio: the MCP reference server, started with `npx`       |
| `docs/`                    | static web site for people: plain HTML, no build                              |

## Run

```
./mcp-examiner                 # every command and option; this text is the command reference
./mcp-examiner run stub        # the mechanical pipeline against the bundled stub server
npm run typecheck              # tsc --noEmit; needs dev dependencies installed
npm test                       # node --test; no dependency. A few seconds, starts the stub server
```

Node 26 runs the `.ts` files directly. There is no build and no runtime dependency.

## Conventions

- Erasable TypeScript only: no enums, parameter properties or namespaces. Imports
  carry the `.ts` extension; types are imported with `import type`.
- A stage module exports `run` (does the work, writes records) and `findings`
  (records to `Finding[]`, pure). The report calls only `findings`.
- A finding is `{rule, severity, level, source, tool, message, evidence}`. Severity
  uses the SARIF words `error`, `warning`, `note`. Level is one of `static`,
  `conformance`, `dynamic`, `model-review`, `eval`.
- A style violation is a finding with `requirement` (`must`, `should`, `may`): a
  departure from the target's `style.md`. It is never counted as an error or a
  warning, and it is kept in `violations`, apart from `findings`.
- A change to a rule that moves the stub's findings is recorded on purpose:
  `node test/stub.test.ts --update` rewrites `test/stub-findings.json`. Read the diff.
- Rule ids are kebab-case and say what is wrong, not which check found it. Every
  rule id has an entry in `EXPLAIN` in `src/rules.ts`; `report` prints the ids
  that lack one.
- A finding's message says what was seen on that tool. Why it matters and what to
  do belong in `EXPLAIN`, once per rule.
- Records use snake_case keys; MCP's own keys keep their camelCase.
- Use the vocabulary in [agent_docs/architecture.md](agent_docs/architecture.md)
  for new names: MCP specification terms first, then testing and eval terms in
  common use.

## Invariants

- **No target knowledge in `src/`.** No server name, tool name, identifier form or
  URL of a real server. If a check needs to know something about a server, it reads
  it from the policy or a skill. The stub server is the only named server.
- **Every message to a target goes through `Session.request`.** No other code opens
  a transport. This is what makes the policy enforceable.
- **The policy fails closed.** A missing key means the restrictive value; an unknown
  key is an error, so a typo cannot open anything.
- **`calls.deny` wins over everything**, including `calls.allow` and annotations.
- **Never send to a model without checking `llm.mode`.** Construct `Llm` with the
  mode the stage needs; it throws before the first request. A stage driven by an
  agent harness calls `harness.permit` first: the mode, and the harness named in
  `llm.harnesses`.
- **Tokens, API keys and OAuth state never enter the repository or a record.**
- **Snapshots are immutable.** Each capture is a new file named by its local time.
  A stage of a date reads the newest snapshot up to the end of that date.
- **All output of a target is under one directory**, `Target.outDir`. No module
  builds an output path itself; they ask `snapshotsDir`, `dataDir`, `reportsDir`.
  The same holds for where a target lives: ask `Target.dir`, do not write `targets/<id>`.
- **Nothing of a local target enters the repository**: no name, URL or tool name
  of a target under `targets-local/` in `src/`, the docs or a committed target.
- **A harness that reads a listing or a result gets no file or shell tool** where
  the harness has a switch for that. That text comes from the server under
  examination. See "Agent harnesses" in [agent_docs/gotchas.md](agent_docs/gotchas.md).
- **Model judgements stay apart from measurements.** Their findings carry level
  `model-review` or `eval` and a `source` naming the model.
- **Reports print no result content**: counts, shapes, scrubbed messages.
- **Ask before a paid model run.** Show `--estimate` first.

## Working on a target

Reading or analysing a target: read its `policy.md` in full, including the prose,
before running anything. Do not widen a policy (`calls.mode`, `allow`,
`store_results`, `llm.mode`) without the user saying so; narrowing it is fine.

What a run teaches about a server goes into that target's skills or the "Known"
section of its policy, not into `agent_docs/`.

## Deep dives

- [agent_docs/architecture.md](agent_docs/architecture.md): how a run flows, the gate, the vocabulary
- [agent_docs/design-analysis-levels.md](agent_docs/design-analysis-levels.md): what each level can and cannot show, outcome classes, adding a stage or rule
- [agent_docs/design-target-policy.md](agent_docs/design-target-policy.md): every policy key, defaults, the gate decision order
- [agent_docs/design-target-skills.md](agent_docs/design-target-skills.md): skill format, fixtures, tasks and graders
- [agent_docs/design-target-style.md](agent_docs/design-target-style.md): a target's style guide, its checks, what belongs in one
- [agent_docs/design-data.md](agent_docs/design-data.md): record formats per stage, what is stored under each storage mode
- [agent_docs/gotchas.md](agent_docs/gotchas.md): traps in MCP servers, in Node type stripping, in model endpoints
- [agent_docs/research-existing-tools.md](agent_docs/research-existing-tools.md): other MCP testing tools and what this one does differently

## Documentation Style

- Plain statements. No em dashes, no emojis, no filler openers or summaries.
- Markdown links for docs to follow; backticks for source paths and symbols.
- Point at the source (file and symbol) instead of copying constants or lists that
  the code owns. The command reference is `./mcp-examiner`; the rule list is `RULES` in
  `src/lint.ts` and the `findings` functions.
- A global rule is stated once, here. Docs under `agent_docs/` link to it.
- Docs change in the same edit as the code they describe. That includes the pages
  under `docs/`, which restate the README for the web and are edited by hand.
