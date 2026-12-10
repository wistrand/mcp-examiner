---
name: eval-by-harness
description: Run mcp-examiner's eval tasks for a target through an agent harness (Claude Code, Codex or another) in place of a model endpoint, with no API key. Use when asked to run the eval stage with a harness, or to let a coding agent solve a target's tasks through the policy gate.
---

# Run a target's eval tasks through a harness

Each task is solved by a fresh, headless run of a harness whose only MCP server is
the examiner. That server lists the target's tools the policy allows, forwards every
call through the gate, and records the run. You are the driver: you start those
runs. You do not solve the tasks yourself, and you do not read `tasks.json`, which
holds the expected answers.

For `claude` and `codex` one command does all of this:
`./mcp-examiner eval <target> --harness <harness> [--runs N] [--model M]`. The steps
below are for another harness, or for driving the runs yourself.

## Steps

1. Ask for the plan. This is also the permission check: it fails when the policy does
   not accept the harness or `llm.mode` is not `results`. Then stop and say so.

   ```
   ./mcp-examiner eval <target> --harness <harness> --plan
   ```

   It prints one JSON line per task: `prompt` (the same for every task),
   `mcp_config_file` (an `mcpServers` document), and the same server as parts:
   `command`, `args`, `env` and the names of the `tools` it will list.

2. Start one headless run per line, in a new empty directory, with that server as
   the only one and no built-in tools. The run reads its task from the server and
   hands its answer back to it.

   Claude Code:

   ```
   cd "$(mktemp -d)" && claude -p "<prompt>" --mcp-config <mcp_config_file> --strict-mcp-config \
     --tools "" --allowedTools "mcp__examiner" --disable-slash-commands --no-session-persistence
   ```

   Codex takes the server as values on the command line and approves MCP tools one
   by one, so the arguments are generated from the plan line. The prompt goes in on
   standard input:

   ```
   mapfile -t CODEX_ARGS < <(echo '<the plan line>' | node skills/eval-by-harness/codex-args.mjs)
   echo "<prompt>" | codex exec - --json -C "$(mktemp -d)" --skip-git-repo-check --ignore-user-config \
     -s workspace-write "${CODEX_ARGS[@]}"
   ```

   Another harness: give it `command` and `args` as a stdio MCP server named
   `examiner`. Flags change between versions; check them with the harness's help.

3. After each run, check that it left a record: one new line in
   `out/<target>/data/<date>/evals/<endpoint>/runs.jsonl`. A harness can exit 0
   without having called anything, or without having started the server at all.
4. Run the tasks one after the other, not in parallel: they share the target's call
   limits and one day's record file.
5. To repeat a task, add `--run 2` (and so on) to the server's `args`. Three runs of
   a task are the least that says something; one is an anecdote.
6. Name the model on the harness's own command line (`--model`), and add
   `--model <label>` to the server's `args` so the record says which it was.
7. Read the result and build the report:

   ```
   ./mcp-examiner report <target>
   ```

## Where the run starts matters

A harness reads instruction files (`CLAUDE.md`, `AGENTS.md`) from the directory it
starts in and its parents, and its built-in tools can read files there.

- Never start it inside the examiner's repository. Its instruction files describe
  the examiner, and `tasks.json` there holds the expected answers. The record
  marks such a run with `started_in_repository: true`; do not count it.
- An empty directory outside any project removes the project's instructions.
  `--tools ""` (Claude Code) removes the built-in file and shell tools, so the
  examiner's server is all the run can use.
- What stays is the user's own setup: global instruction files, memory, and the
  harness's system prompt. That is the harness as its user runs it, and part of
  what is measured. Claude Code's `--bare` would remove it, but it also refuses
  the subscription sign-in and wants an API key.

## Harness details that bite

- Claude Code: `--output-format json` makes the run print its own account at the
  end, with turns, tokens and cost. Keep it next to the record if you need those;
  the examiner does not read it.
- Claude Code keeps MCP state per project, including servers disabled by name. A
  directory outside every project avoids a server that comes up with no tools.
- Codex with `--ignore-user-config` has no stored tool approvals, which is why the
  generated arguments approve each tool. Without them every call is refused, and
  the run still exits 0.
- Codex starts the server with only the environment in the arguments. The plan's
  `env` carries `PATH` and `HOME`. A target whose policy reads a token from the
  environment needs that variable too; do not put a token on a command line,
  where every local user can read it. Use a login the examiner stores, or Claude
  Code, which passes its own environment on.
- Codex writes a trust entry for each directory into its home, also when it
  ignores the user's config. To leave your own setup untouched, give the run a
  private home: `CODEX_HOME=<dir>` with your `auth.json` linked into it.
- Your own harness settings apply to every run. A setting that turns on extended
  thinking makes runs several times slower.

## What to expect

- A run that ends without an answer is recorded as `no_answer` with the calls it
  made. Start it again only once; a second failure is a result.
- A task graded by a rubric is judged by `serve` itself, with a second fresh run of
  the same harness and no tools. With a harness that is not built in it stays
  ungraded.
- Token counts are not recorded. The harness knows them; the examiner does not.
- The harness's own system prompt and tool handling shape the run. Results from two
  harnesses, or from a harness and a model endpoint, are not one series.

## Rules

- Never give the harness the target's real endpoint or credentials. The examiner's
  server is the only way in; that is what keeps the policy in force.
- Do not add tools, a shell or web access to the run to "help" it.
- Do not edit the policy to make a refusal go away.
- The target's `policy.md` may add limits in prose. Read it before step 1.
