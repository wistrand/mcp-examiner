# mcp-examiner

mcp-examiner analyses any MCP (Model Context Protocol) server. It reads the tool
listing, checks the protocol, calls the tools that are safe to call and repeats those
calls with one mistake at a time. Then it writes one HTML report of what it found,
why each finding matters and what to do next.

Web site: [mcp-examiner.org](https://mcp-examiner.org), served from `docs/`.

The examiner knows nothing about any particular server. Everything specific to a
server lives in a target directory: a policy that says what may be done to it, and
skills that hold what has been learned about it.

## What a run gives you

- A report under `out/<target>/reports/`. One self-contained file; open it in a
  browser. Each build is a new file named by the time it was built.
- Findings. Each one is a rule that fired on a tool, with a severity (`error`,
  `warning`, `note`) and an explanation for the server's owner and for someone who
  only uses the server.
- Style violations, if the target has a style guide: the tools that depart from
  the owner's own rules. They are counted apart from findings.
- A snapshot of the tool listing each time one is captured, so that a later run can
  show what changed.

## Install

To install, clone the repository. There is no package to install and nothing
to build: Node runs the TypeScript sources directly, with no runtime dependency.

```
git clone https://github.com/wistrand/mcp-examiner.git
cd mcp-examiner
./mcp-examiner
```

It needs Node 26 or later and git. `./mcp-examiner` with no arguments prints every
command; all commands are run from the root of the clone. To update, `git pull`.

`npm install` is needed only for `npm run typecheck`.

## Try it first on the bundled server

The repository holds a small MCP server with planted defects, and a target for it.
The server is started as a local child process. Nothing leaves the machine.

```
./mcp-examiner run stub
```

This takes a few seconds and prints one block per stage:

```
== snapshot
8 tools -> out/stub/snapshots/main.<date>T<time>.json

== conformance
note     capability-served-not-declared             1
...
== smoke
[  1/9]    0.00s ok              search_notes
[  8/9]        - not_called      delete_note  calls.deny matches (delete_*)
...
== report
grade F (25 of 100: 6 of 8 tools with an error or warning); 23 findings: 2 errors, 7 warnings, 14 notes; 24 style violations: 14 MUST, 10 SHOULD, 0 MAY; 3 on rules marked questionable (?) -> out/stub/reports/main.<date>T<time>.html

What to do next (the report says why):
  1. Read the 2 errors first
  ...
```

Open the report: the `== report` block names the file. The stub's policy and skills
in `targets/stub/` are a worked example of everything described below.

What each stage does:

| Stage       | What happens                                                                                   |
|-------------|------------------------------------------------------------------------------------------------|
| snapshot    | asks the server for its tools, prompts and resources and stores the answer                     |
| conformance | sends protocol methods and checks the answers against the MCP specification                    |
| lint        | checks the stored listing against static rules; nothing is sent                                |
| smoke       | calls each tool the policy allows once, with arguments that should work                        |
| negative    | repeats each call that answered, with one mistake at a time, and records how the server reacts |
| pagination  | for tools with a page size: asks for a small, a larger and an oversize page                    |
| style       | checks the listing and the results against the target's own `style.md`, if it has one          |
| report      | recomputes all findings from the stored records and writes the HTML page                       |

Two more bundled targets, `microsoft-learn` and `aws-knowledge`, point at real public
servers that need no login. Their policies allow no tool call, so only the stages
that read the listing run. These are other people's services: keep it that way
unless you have a reason, and read the policy first.

```
./mcp-examiner run microsoft-learn --steps snapshot,conformance,lint,report
```

`everything` is the MCP project's reference server, run over stdio with `npx`. It
is a real server on your own machine, so its policy allows the read-only tools and
every mechanical stage runs. The first run downloads the package from npm:

```
./mcp-examiner run everything
```

To hand a target and its results to someone else, see
[Sharing a target and its results](#sharing-a-target-and-its-results).

## Reading the report

The page has up to eight parts, in this order:

| Part                  | What it answers                                                                                  |
|-----------------------|--------------------------------------------------------------------------------------------------|
| Summary               | A grade from A to F, counts of findings and affected tools, and which stages ran.                |
| What to do next       | Numbered steps with the commands to run, worked out from this report's data.                     |
| Findings              | One row per rule. Open a row for why it matters, what to change and every tool it was seen on.   |
| Tool overlap          | Tools that could answer the same request: a count from the words beside a reviewer's judgement.  |
| Style guide           | Only with a `style.md`: one row per rule of the target's own guide, and the tools that depart.   |
| Each stage in numbers | What each stage measured: how the calls went, how wrong calls were answered, how paging behaves. |
| Policy in force       | What the examiner was allowed to do, and the gate's reason for every tool it did not call.       |
| Every tool            | One row per tool: gate decision, smoke result, wrong calls accepted, links to its findings.      |

Start with "What to do next". The `report` command prints the same steps on the
console.

Under the title, one line names the model behind the judgements, and the harness if
one drove it. When no model was used, the line says so. The detail is in the stage
table.

The grade's score starts at 100 and loses the percentage of listed tools that have
an error or warning in a measured area (protocol, listing, behaviour). A tool counts
once, however many findings it has. Notes and style violations cost nothing. With a
measured error the grade is no better than B. Each area also gets a score of its
own, worked out the same way. What a model judged is scored beside the grade and is
never part of it. The numbers are in `grade` in `src/report.ts`.

Findings are grouped by how they were found: read from the listing, seen in the
protocol, measured by calling tools, judged by a reviewer, or seen while a model used
the tools. Judgements are opinions and are kept apart from measurements.

In the table of stages, "none found" means that the checks of that stage found
nothing. That does not mean the server passed: a stage sees only what it checks, a
stage marked "partly" left tools or checks out, and a stage that did not run knows
nothing. The snapshot only stores the listing and checks nothing itself.

Severity means the same everywhere:

| Severity | Meaning                                                       |
|----------|---------------------------------------------------------------|
| error    | broken or unsafe; fix it, or keep agents away from it         |
| warning  | likely to make an agent call wrongly or misread an answer     |
| note     | good to know; costs clarity or tokens, seldom breaks anything |

Style violations are not findings and have no severity. Each carries the level of
the rule it departs from: MUST, SHOULD or MAY. They are listed in the "Style guide"
part and counted on their own card in the summary.

"Tool overlap" sets two measures side by side, one row per tool. The measured one
counts words: how close a tool's description and parameter names are to those of
another tool. No model is used, and tools that do the same thing in other words are
missed. The judged one is what a reviewer said after reading the listing (step 7
below); until a review has run, only the measured column is filled. A tool named by
both is the strongest case.

The review also asks the reviewer about each pair the count names. When the reviewer
sees no overlap in a pair, the report gives the reason: what tells the two tools
apart, or that they are variants of one tool for another kind of object.
`./mcp-examiner review my-server --pairs` asks only about those pairs and adds the
answers to that day's judgements.

The report shows counts, shapes and scrubbed messages, never the content of a tool
result.

## Analysing your own server

Each step says what is sent to the server. Until step 4 no tool is called.

### 1. Create the target

```
./mcp-examiner new my-server
```

This copies `targets/_template/` to `targets/my-server/`. The new policy allows
nothing: no tool calls, only the shape of results stored, nothing sent to a model.

For a server whose name, endpoints or tool listing should not be committed, use
`./mcp-examiner new my-server --local`. The target then lives in `targets-local/`, which git
ignores. Every command works the same. Output under `out/` is never committed, for
any target.

### 2. Point it at the server

Edit the block at the top of `targets/my-server/policy.md`:

```json
"endpoints": { "main": { "transport": "streamable-http", "url": "https://mcp.example.com/mcp" } },
"auth": { "method": "oauth" },
```

The ways to reach a server:

| Server                          | In the policy                                                                                  |
|---------------------------------|------------------------------------------------------------------------------------------------|
| local, started as a process     | `"transport": "stdio"` with `"command": ["node", "server.js"]`; `"auth": { "method": "none" }` |
| over HTTP, no login             | `"transport": "streamable-http"` with a `"url"`; `"auth": { "method": "none" }`                |
| over HTTP, a fixed bearer token | `"auth": { "method": "bearer", "token_env": "MY_SERVER_TOKEN" }`                               |
| over HTTP, a fixed header       | on the endpoint: `"headers_env": { "X-Api-Key": "MY_SERVER_KEY" }`                             |
| over HTTP, OAuth                | `"auth": { "method": "oauth" }`, then log in as below                                          |
| over HTTP, OAuth, given client  | also `"client_id"` in `auth`, when the server registers no client itself; its owner has the id |

The policy names an environment variable, never the token or key itself; set the
variable in the shell that runs `./mcp-examiner`. A header from `headers_env` can be combined
with any `auth.method`. A stdio server is started from the repository root with a
small environment; pass more with `"env": { "NAME": "value" }` on the endpoint, where
`"$env:NAME"` as the value takes it from your shell. Every key is described in
[agent_docs/design-target-policy.md](agent_docs/design-target-policy.md).

For OAuth, log in once. A browser opens; the tokens are stored under
`~/.config/mcp-examiner/`, outside the repository.

```
./mcp-examiner auth my-server login
```

Fill in the prose sections of the policy as well: who owns the server, who agreed to
the analysis, which account is used. The next person to run it reads that first.

### 3. Look without calling anything

```
./mcp-examiner run my-server
```

With `calls.mode` still `none`, this captures the listing, checks the protocol and
runs the static rules. The smoke, negative and pagination stages print `not_called`
for every tool and call nothing. The report already holds the findings on names,
descriptions, schemas and annotations.

### 4. Decide what may be called

```
./mcp-examiner policy my-server
```

This lists every tool with the gate's decision and its reason. Then set `calls` in
the policy:

```json
"calls": { "mode": "read-only", "allow": [], "deny": ["delete_*", "send_*"] },
```

| `calls.mode` | Tools that are called                                             |
|--------------|-------------------------------------------------------------------|
| `none`       | none                                                              |
| `read-only`  | tools the server marks `readOnlyHint`, and those in `calls.allow` |
| `listed`     | only those in `calls.allow`                                       |

`calls.deny` wins over everything. `readOnlyHint` is the server's own claim, so read
the descriptions and deny every tool that writes, sends or costs money, whatever its
annotations say. The report's first step names tools that are marked read-only and
named like a write. Run `./mcp-examiner policy my-server` again to check the patterns match.

Set `data.store_results` at the same time. `shape` keeps only the structure of a
result, `redacted` keeps the structure with the values replaced, `full` keeps the
result. Stage data stays out of git in every mode.

### 5. Call the tools

```
./mcp-examiner run my-server
```

A new snapshot is captured and the dynamic stages now do their work. Smoke
takes arguments from fixtures, then from schema examples, defaults and enum members,
and last from a guess. A call refused on guessed arguments is not counted against the
server.

### 6. Give tools arguments that work

The report lists the tools that did not answer. Try a call by hand, through the same
gate:

```
./mcp-examiner call my-server search_notes --args '{"query": "note", "limit": 5}'
```

Write each working call into `fixtures.json` in `targets/my-server/skills/`. A
fixture can save a value from its result for a later one:

```json
{ "calls": [
  { "tool": "search_notes", "arguments": { "query": "note", "limit": 5 }, "save": { "note_id": "/items/0/id" } },
  { "tool": "get_note", "arguments": { "note_id": "${note_id}" } }
] }
```

The fixture format is in
[agent_docs/design-target-skills.md](agent_docs/design-target-skills.md).

Then call the ones that failed again and let the later stages use the new answers:

```
./mcp-examiner smoke my-server --retry
./mcp-examiner negative my-server
./mcp-examiner pagination my-server
./mcp-examiner report my-server
```

### 7. Optional: have the listing judged, and let a model use the tools

`review` asks questions that rules cannot answer: is the purpose of each tool clear,
do tools overlap, are side effects stated. Nothing is sent to the server.

```
./mcp-examiner review my-server --worksheet
```

With `--worksheet` nothing is sent to a model either. The command writes a file that
a person or a coding agent fills in; run `report` again afterwards.

To use a model, the policy's `llm.mode` must allow it: `metadata` for `review`,
`results` for `eval`. The model is reached through an OpenAI-compatible chat
completions endpoint, OpenRouter by default. Both commands cost money; `--estimate`
shows the size first and sends nothing.

```
export OPENROUTER_API_KEY=...
./mcp-examiner review my-server --estimate
./mcp-examiner review my-server --model <model id>
./mcp-examiner eval my-server --estimate
./mcp-examiner eval my-server --model <model id> --runs 3
```

`eval` gives a model the questions in the target's `tasks.json` and the tools, through
the policy gate, and grades the answers. By default the model finds tools as a client
with a large catalogue does: it sees each name and the first sentence of the
description, and loads full definitions with a search (`--tools search`). `--tools
all` sends every definition with every request instead. `MCPE_LLM_BASE_URL`,
`MCPE_LLM_API_KEY` and `MCPE_MODEL` override the defaults.

A target can carry its own model settings in the policy: `llm.base_url` pins the
endpoint, `llm.api_key_env` names the environment variable that holds its key (the
name, never the key), `llm.model` is the model when the run names none, and
`llm.headers` adds headers a gateway asks for (`"$env:NAME"` reads a variable).

```json
"llm": { "mode": "metadata", "base_url": "https://gateway.example/v1", "api_key_env": "MY_GATEWAY_KEY",
         "model": "<model id>", "headers": { "X-Gateway-Category": "safe" } }
```

#### Without an API key: an agent harness

A coding agent's command line (Claude Code, Codex and others) can do the review and
the eval on its own model and sign-in. The examiner then calls no model and needs
no key. What the harness sees goes to the harness's model provider, so the policy
has to name it:

```json
"llm": { "mode": "results", "harnesses": ["claude", "codex"] }
```

```
./mcp-examiner review my-server --harness claude
./mcp-examiner eval my-server --harness claude --runs 3
```

Both commands start the harness themselves, headless, in a new empty directory.
`--model` names the harness's model; for `claude` it is `sonnet` when not given.
`claude` and `codex` are built in.

- For `review` the harness answers the same batches a model endpoint would, one
  fresh run per batch with no tools at all, and the answers pass the same checks.
- For `eval` each task gets a fresh run whose only tools come from an MCP server of
  the examiner (`./mcp-examiner serve`). It lists the tools the policy allows, sends
  each call through the gate and records the run; the harness reads its task from
  it and hands its answer back to it.
- Another harness: `eval --harness NAME --plan` prints what to start it with, and
  `review --worksheet --harness NAME` writes the worksheet for it. The skills under
  [skills/](skills/) say how to do either by hand.

A run through a harness is shaped by the harness: its system prompt, its own way of
finding tools. The record names the harness. Token counts are not known. A task
graded by a rubric is judged by a second, fresh run of the same harness with no tools.

A listing and a tool result are text from the server under examination, and a
harness reads them. Claude Code is started with no built-in tool, so such text
cannot make it read or write a file. Codex keeps its shell: its sandbox stops
writes and the network, not reads. Weigh that before giving Codex a server you
do not trust.

### 8. Optional: check your own style guide

If the server's owner has rules for names, descriptions, arguments, results and
vocabulary, write them into `targets/my-server/style.md`: a JSON block of rules
and the guide as prose. Each rule names a generic check and gives it its data.

```json
{ "id": "name-length", "level": "must", "check": "tool-name-max", "max": 64,
  "title": "The name is 64 characters or fewer", "why": "Model APIs refuse longer names." }
```

```
./mcp-examiner style my-server
```

A tool that departs from a rule is a style violation, marked MUST, SHOULD or MAY after
the rule. Violations are counted apart from errors, warnings and notes: a guide is a
convention, and a tool name in another form breaks nothing by itself. The report gets
a "Style guide" part with one row per rule: how it was checked and how many tools
depart from it. `./mcp-examiner findings my-server --style` prints the violations.

A rule can carry `"questionable"` with a sentence on why it, or its level, is in
doubt. It is still checked, and the report marks it and counts its violations apart.
Rules that need a reader are added to the review worksheet. `targets/stub/style.md` is an example, and
the format is in
[agent_docs/design-target-style.md](agent_docs/design-target-style.md).

### 9. Keep it current

Servers change their tools without notice.

```
./mcp-examiner snapshot my-server
./mcp-examiner diff my-server
./mcp-examiner monitor my-server --hours 1
```

A later snapshot lets `diff` show what was added, removed, renamed or
changed. `monitor` polls the tool list for a while and records what moves.

Write what a run taught into `targets/my-server/skills/` and the "Known" section of
the policy: working calls, traps, limits. The next run and the agents that use the
server start from there.

## With a coding agent

A coding agent can run the examiner for you. Start it in the clone and say what
you want:

```
cd mcp-examiner
claude          # or: codex
```

```
Examine the MCP server at https://example.com/mcp. Create a target for it,
run what its policy allows without calling a tool, and show me the report.
```

The agent reads [CLAUDE.md](CLAUDE.md) on start (`AGENTS.md` is the same file),
which holds the commands and the rules: read the policy first, never widen it
without being told, ask before a paid model run. No skill has to be installed.

An agent started this way has its shell and its file tools while it reads the
server's listing and results, and that text is written by the server. That is
fine for your own server. For a server you do not trust, run the commands
yourself; `review --harness claude` and `eval --harness claude` start Claude Code
with no such tools. Codex keeps a shell that can read files.

## Sharing a target and its results

`pack` writes one zip that holds a target and its newest results. Someone with a
clone of this repository unpacks it and has the same target, records and report.

### Make a pack

```
./mcp-examiner pack my-server
```

The last line names the file: `out/my-server/packs/my-server.<date>.<time>.zip`.
`--date 2026-12-09` packs another day's records in place of the newest.

| In the pack                             | Why                                                       |
|-----------------------------------------|-----------------------------------------------------------|
| the target's directory                  | the policy, the skills, the style guide, the readme       |
| the records of one date                 | what every stage wrote, so the report can be built again  |
| the two newest snapshots per endpoint   | the listing the records are about, and the one before it  |
| the newest report of that date          | to open at once                                           |
| `README.md` in the output directory     | how to use the pack; it replaces no file of a clone       |
| `pack.json`                             | when it was packed, for which date, and every file's name |

Not in the pack: login state, older dates, and the files a harness run was started
with.

### Use a pack

1. Get a clone of this repository and Node 26:

   ```
   git clone https://github.com/wistrand/mcp-examiner.git
   cd mcp-examiner
   ```

2. Unpack the zip at the root of the clone:

   ```
   unzip my-server.2026-12-10.2026-12-10T171551.zip
   ```

   The names in the zip are the paths of a clone, so the target lands in
   `targets/my-server/` (or `targets-local/my-server/`) and its output in
   `out/my-server/`.

3. Then any of these:

   | To                              | Do                                                                 |
   |---------------------------------|--------------------------------------------------------------------|
   | read the report                 | open the file under `out/my-server/reports/` in a browser          |
   | build the report again          | `./mcp-examiner report my-server --date 2026-12-10`                |
   | see the findings as data        | `./mcp-examiner findings my-server --date 2026-12-10`              |
   | run the stages again, as of now | `./mcp-examiner run my-server`                                     |
   | see what the policy allows      | `./mcp-examiner policy my-server`                                  |

   The date is the one in the zip's name. Reading the report and building it
   again need no network and no login. Running the stages again reaches the
   server: a target with a login needs `./mcp-examiner auth my-server login` first.

### Before you send one

- A pack of a target under `targets-local/` names the target and its endpoints.
  Send it only to people who may see that target.
- With `"store_results": "full"` in the policy, the records hold what the tools
  returned. `pack` says so when it writes the file.
- `unzip` asks before it replaces a file. A pack of a target that the clone
  already has replaces that target's policy and skills if you say yes.

## What each command sends

| Command                                       | To the server                                         | To a model                               |
|-----------------------------------------------|-------------------------------------------------------|------------------------------------------|
| `snapshot`, `monitor`                         | list methods                                          | nothing                                  |
| `lint`, `style`, `diff`, `report`, `findings` | nothing                                               | nothing                                  |
| `conformance`                                 | protocol methods, one unknown tool name               | nothing                                  |
| `smoke`, `negative`, `pagination`, `call`     | tool calls the policy allows                          | nothing                                  |
| `review --worksheet`                          | nothing                                               | nothing                                  |
| `review`                                      | nothing                                               | the tool listing                         |
| `eval`                                        | tool calls a model chooses, if the policy allows them | the listing, the skills and tool results |
| `review --harness`                            | nothing                                               | by the harness: the tool listing         |
| `eval --harness`                              | tool calls the harness chooses, if the policy allows  | by the harness: the same as `eval`       |

Run `./mcp-examiner` with no arguments for every command and option.

## Safety defaults

- A new policy allows nothing. A missing key means the restrictive value, and an
  unknown key is an error, so a typo cannot open anything.
- Every message to a server passes one gate that applies the policy. `calls.deny`
  wins over `calls.allow` and over annotations.
- Tokens and API keys are read from the environment or from
  `~/.config/mcp-examiner/`. They never enter the repository or a record.
- Error messages are scrubbed of things that look like tokens, mail addresses and
  long identifiers before they are stored. Under `shape` they are not stored.
- Nothing is sent to a model unless `llm.mode` allows it.

## Where things go

| Path                                        | Holds                                                                         |
|---------------------------------------------|-------------------------------------------------------------------------------|
| `targets/<id>/README.md`                    | what the target is and how to run it, in brief                                |
| `targets/<id>/policy.md`                    | what may be done to the server, and why                                       |
| `targets/<id>/style.md`                     | optional: the owner's style rules, checked by `style` and shown in the report |
| `targets/<id>/skills/<name>/`               | knowledge about the server, fixtures, eval tasks                              |
| `out/<id>/snapshots/<endpoint>.<time>.json` | the listing as captured; never overwritten                                    |
| `out/<id>/data/<date>/<stage>/`             | stage records                                                                 |
| `out/<id>/reports/<endpoint>.<time>.html`   | a report per build                                                            |
| `out/<id>/packs/<id>.<date>.<time>.zip`     | one zip per `pack` run: the target and its newest results, for another clone  |
| `~/.config/mcp-examiner/`                   | OAuth tokens, outside the repository                                          |

Everything the examiner writes about a target is under `out/<id>/`. Snapshots and
reports carry the local time in their names (`2026-12-09T100848`), so nothing is
overwritten and the names sort by time. A report built from another day's data has
`.data-<date>` added.

To put the output elsewhere:

| Setting                          | Effect                                                                 |
|----------------------------------|------------------------------------------------------------------------|
| `--out DIR` or `MCPE_OUT=DIR`    | another root for all targets; a target writes to `DIR/<id>/`           |
| `"output": { "dir": "..." }`     | in a policy: this target's directory, relative to the repository       |
| `"output": { "reports": "..." }` | in a policy: another name or path for `snapshots`, `data` or `reports` |

The command line and the environment win over the policy.

Stage data is kept per day, and a report describes one day. To add to an earlier
day's analysis, pass `--date YYYY-MM-DD` to each command. A target with several
endpoints takes `--endpoint NAME`; the default is the first one in the policy.

## When something looks wrong

| What you see                              | What it means and what to do                                                         |
|-------------------------------------------|--------------------------------------------------------------------------------------|
| `no snapshot of <id>/<endpoint>`          | Nothing has been captured yet. Run `./mcp-examiner snapshot <id>`.                   |
| every tool is `not_called`                | The policy allows none. `./mcp-examiner policy <id>` gives the reason for each tool. |
| a stage says "not run" although it ran    | It ran on another day. Pass that day's `--date`, or run it again today.              |
| a call fails with an authorization error  | `./mcp-examiner auth <id> status`, then `refresh` or `login`.                        |
| the policy is rejected for an unknown key | Intended: check the spelling against the key table in the policy design doc.         |
| many tools "refused a guessed call"       | The schema did not give enough to build a valid call. Add fixtures (step 6).         |
| `npm run typecheck` cannot find `tsc`     | Run `npm install` once.                                                              |

## For agents

See [CLAUDE.md](CLAUDE.md). How a person hands the work to an agent is in
[With a coding agent](#with-a-coding-agent).

## Tests

```
npm test
```

The tests use Node's own runner and need no install. They cover the gate's
decisions, redaction, how answers are classed, and the findings the stub server
is known to raise (`test/stub-findings.json`).

## License

[Apache License 2.0](LICENSE).
