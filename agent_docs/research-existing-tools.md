# Research: existing tools

Surveyed by web search on 2026-12-10. Each claim below comes from the linked
project page, package listing or write-up as a search returned it; no tool was
installed or run. Versions and features move fast in this field, so check the
link before relying on a row.

## Interactive and scripted clients

| Tool                                                                 | Covers                                                                              | Does not cover                              |
|----------------------------------------------------------------------|-------------------------------------------------------------------------------------|---------------------------------------------|
| [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector) | manual listing and calls, auth debugging; a `--cli` mode with JSON output for CI; the newer docs add a TUI and a load-testing page | findings, records per run, a call policy    |

## Linters of the tool listing

| Tool                                                                    | Covers                                                                 | Does not cover                      |
|-------------------------------------------------------------------------|------------------------------------------------------------------------|-------------------------------------|
| [mcp-lint](https://pypi.org/project/mcp-lint/) (PyPI)                   | connects over stdio or SSE, 23 deterministic rules, a score, exit codes for CI | behaviour under calls               |
| [mcp-lint](https://socket.dev/npm/package/mcp-lint) (npm)               | JSON Schema keywords that particular clients do not support, a score per tool | behaviour under calls               |
| [mcpvet](https://pypi.org/project/mcpvet/)                              | lint and contract tests in one CLI, a GitHub Action                    | negative calls, model stages        |
| [mcp-conform](https://socket.dev/npm/package/@fernforge/mcp-conform)    | starts the server over stdio, lints the schemas a client receives, a 0 to 100 score | remote servers with login           |
| [mcp-schema-lint](https://tessl.io/registry/trysac/mcp-schema-lint)     | a saved `tools/list` file: names, description quality, untyped parameters, token weight | `$ref`, a live server               |
| [mcpolish](https://pypi.org/project/mcpolish/)                          | vague or colliding descriptions, description against schema            | behaviour under calls               |
| [mcp-tool-lint](https://socket.dev/npm/package/mcp-tool-lint)           | static defects in tool definitions                                     | behaviour under calls               |

Most of these give one score. A study of 856 tools on 103 servers
([arXiv 2602.14878](https://arxiv.org/abs/2602.14878)) is the best source found on
whether description quality changes what an agent does.

## Protocol conformance

| Tool                                                                              | Covers                                                                    | Does not cover               |
|-----------------------------------------------------------------------------------|---------------------------------------------------------------------------|------------------------------|
| [modelcontextprotocol/conformance](https://github.com/modelcontextprotocol/conformance) | the official suite: client and server scenarios; the measure behind the SDK tiers; its README calls it unstable | tool quality, data handling  |
| [mcp-tester](https://docs.rs/crate/mcp-tester/latest) (Rust)                      | conformance in five domains (core, tools, resources, prompts, tasks), per-tool tests, scenario files | model stages, a call policy  |
| [mcp-validator](https://github.com/Janix-ai/mcp-validator)                        | protocol compliance of a server                                           | tool quality                 |

`src/conformance.ts` is a small set of checks, not a replacement for the official
suite. For a server you write, run the official suite as well.

## Runtime probing and fuzzing

| Tool                                                                          | Covers                                                                         | Does not cover                         |
|-------------------------------------------------------------------------------|--------------------------------------------------------------------------------|----------------------------------------|
| [mcp-server-fuzzer](https://github.com/Agent-Hellboy/mcp-server-fuzzer)       | fuzzes tool arguments and protocol messages with Hypothesis; invariants checked after each call | a gate on which tools may be called    |
| [wallfacer](https://docs.rs/crate/wallfacer-core/latest) (Rust)               | a runtime harness with property packs                                          | not examined further                   |
| mcp-quality-gate ([write-up](https://www.indiehackers.com/post/i-tested-anthropics-reference-mcp-servers-and-found-72-of-parameters-were-undocumented-so-i-built-a-quality-gate-c56be93f04)) | 17 live tests, a score over compliance, description quality, efficiency | outcome classes per kind of mistake    |

A fuzzer sends many calls to find a crash. The negative stage here sends one
mistake per call and classes the answer by what an agent could learn from it.
The two answer different questions; a fuzzer belongs on a server you own.

## Security scanners

| Tool                                                                    | Covers                                                                                  | Does not cover                    |
|-------------------------------------------------------------------------|-----------------------------------------------------------------------------------------|-----------------------------------|
| [Snyk Agent Scan](https://github.com/snyk/agent-scan), formerly mcp-scan by Invariant Labs | prompt injection, tool poisoning, toxic flows, changed tools by hash; scans agent configurations and skills; some modes send tool names and descriptions to Snyk | usability, behaviour of valid calls |
| [Cisco MCP Scanner](https://github.com/cisco-ai-defense/mcp-scanner)    | YARA rules, a model as judge, the vendor's inspect API; a mode that analyses a server's source code | usability, contract checks        |

These look for a hostile server. This project assumes the server is yours or one
you were allowed to analyse, and looks for what makes an honest server hard to
use. Its `description-injection-phrase` and `injection-suspect` rules overlap
with the scanners in a small way and are no substitute for them.

## Evals of tool use

| Tool                                                                                                                                                 | Covers                                                                                | Does not cover                     |
|------------------------------------------------------------------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------------|------------------------------------|
| [Arcade Evals](https://docs.arcade.dev/en/guides/create-tools/evaluate-tools/create-evaluation-suite)                                                | tool selection and argument filling from definitions alone, without executing tools   | results of real calls              |
| [mcp-evals](https://github.com/mclenhard/mcp-evals)                                                                                                  | a model scores tool answers; a GitHub Action that comments on a pull request          | measurements apart from judgements |
| [MCPEval](https://github.com/SalesforceAIResearch/MCPEval)                                                                                           | research framework: synthetic tasks, tool-call correctness                            | the mechanical layers              |
| [gevals](https://pkg.go.dev/github.com/genmcp/gevals)                                                                                                | declarative rules on a run: required and forbidden tools, call limits, order          | the mechanical layers              |
| [GitHub's offline evaluation](https://github.blog/ai-and-ml/generative-ai/measuring-what-matters-how-offline-evaluation-of-github-mcp-server-works/) | a method, not a tool: selection as classification, with precision and recall per tool | reuse outside their server         |

## The testing tradition this borrows from

Contract testing and schema-based fuzzing of HTTP APIs (for example Schemathesis
for OpenAPI) are where the smoke contract check and the negative cases come from.

## What this project does differently

Each layer above has a tool of its own. What was not
found in one tool:

- One run across the levels, sharing one snapshot and one set of baselines, so a
  finding at one level can be read against another (an annotation the model review
  doubts, a description the eval shows to mislead).
- A per-target policy enforced at one gate, failing closed. The tools above assume
  the server is yours and disposable, or leave the choice of calls to the operator.
- Storage modes, so a server with confidential data can be analysed and reported
  on without its data being kept.
- Findings by rule with the evidence, not a score.
- Negative results classed by what the error tells an agent, and split by whether
  the tool's own schema forbade the call.
- Model judgements kept apart from measurements, with the model named.
- Target knowledge in the Agent Skills format, usable outside the examiner.

Where another tool is the better choice: a hostile or unknown server (a security
scanner first), an SDK or server of your own against the specification (the
official conformance suite), crash hunting (a fuzzer).

## Not built, on purpose

- Fuzzing beyond one mistake per call. Combinations multiply calls and mostly
  rediscover the same validation gap; the fuzzers above do it for a server you own.
- Write-path testing. It needs setup and teardown per server; a target that wants
  it lists the tools in `calls.allow` and supplies fixtures.
- Load testing. `monitor` and the timings in smoke records are the extent of it.
- Security scanning for a hostile server. See the scanners above.
