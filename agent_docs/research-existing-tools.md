# Research: existing tools

Written from memory of the field, not from a fresh survey. Verify a tool's current
state before relying on a claim here.

| Kind                         | Examples                                         | Covers                                     | Does not cover                              |
|------------------------------|--------------------------------------------------|--------------------------------------------|---------------------------------------------|
| Interactive inspector        | MCP Inspector (modelcontextprotocol/inspector)   | manual listing and calls, auth debugging   | repeatable runs, records, policy            |
| Security scanners            | mcp-scan and similar                             | tool poisoning, rug pulls by hashing descriptions | behaviour under calls, usability     |
| Protocol conformance suites  | the specification's own conformance work, SDK test suites | protocol correctness                | tool quality, data handling                 |
| Eval frameworks              | general LLM eval harnesses with MCP adapters     | task success with tools                    | the mechanical layers; per-target call policy |
| API testing tradition        | contract testing, schema-based fuzzing (for example Schemathesis for OpenAPI) | the methods negative and contract testing borrow | MCP |

## What this project does differently

- One tool across the levels, sharing one snapshot and one set of baselines, so a
  finding at one level can be read against another (an annotation the model review
  doubts, a description the eval shows to mislead).
- A per-target policy enforced at one gate. The tools above assume the operator
  decides call by call, or that the server is disposable.
- Storage modes, so a server with confidential data can be analysed and reported
  on without its data being kept.
- Target knowledge in the Agent Skills format, usable outside the analyzer.

## Not built, on purpose

- Fuzzing beyond one mistake per call. Combinations multiply calls and mostly
  rediscover the same validation gap.
- Write-path testing. It needs setup and teardown per server; a target that wants
  it lists the tools in `calls.allow` and supplies fixtures.
- Load testing. `monitor` and the timings in smoke records are the extent of it.
