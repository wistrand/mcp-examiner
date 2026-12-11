# Design: analysis levels

Five levels, ordered by how much they touch the target and how much they cost.
Each can run alone. A level that did not run has no findings, which is not a pass;
the report says "not run".

| Level          | Modules                                      | Shows                                                | Cannot show                                  |
|----------------|----------------------------------------------|------------------------------------------------------|----------------------------------------------|
| `static`       | `snapshot`, `lint`                           | what the listing says and how it changed             | whether any of it is true                    |
| `conformance`  | `conformance`                                | how protocol methods behave                          | anything about tool behaviour                |
| `dynamic`      | `smoke`, `negative`, `pagination`, `monitor` | what tools do with valid and invalid input           | tools the policy does not allow; write paths |
| `model-review` | `review`                                     | whether a reader can understand the listing          | behaviour; it is opinion with a quote        |
| `eval`         | `evals`                                      | whether a model reaches right answers with the tools | why, beyond the trajectory                   |

## Why measurements and judgements are kept apart

A lint finding is reproducible: same snapshot, same finding. A model's judgement is
not, and a different model disagrees. Mixing them makes a report's counts
meaningless across dates. So model findings carry their own level and a `source`
of `model:<id>` or `agent:<who>`, and the report gives them their own section.

One cross-check joins the two: `review.findings` reports
`gate-allows-tool-judged-to-act` when the reviewer judges a tool to write or act
and the gate would call it. The gate reads annotations only, and annotations are
the server's own claim.

## Static

Rules live in `RULES` in `src/lint.ts`. A rule is a function from a snapshot to
findings and has no access to the network. Heuristic rules (name verbs, prose
patterns) say so in their message.

`annotation-readonly-contradicts-name` reads only the name. It is an error when
the name leads with a verb that changes data, or with no verb (`delete_note`,
`note_delete`). It is a warning when the name leads with a verb that reads or only
starts something (`get_update_status`, `run_query`): there the acting word is
often the object. A leading group name that three or more tools share
(`notes_run_query`) is passed over first; see `actsFirmly` in `src/lint.ts`.

`lint.likeness` scores every pair of tools on what a model reads to choose one:
the cosine of the two descriptions, with words weighted by how rare they are in
the listing, averaged with the share of parameter names in common, each name weighted the
same way. A pair at
`LIKENESS_MIN` or above raises `tools-read-alike` on both tools. It is a count of
words: it finds tools that read alike, not tools that do the same thing. The
review rule `tool-overlap` is the judgement on that, and the report shows the two
side by side.

`snapshot.diff` matches tools by name, then pairs a removed and an added tool with
the same fingerprint as a rename.

## Conformance

Observations are recorded even when nothing is wrong, so the report can show what
was seen. A finding is raised only where the specification states a requirement
or a client would break.

## Dynamic

Smoke arguments, in order of trust: fixture, schema `examples`, `default`, enum
member, guess. `argument_source` records which. A failed call with guessed
arguments is not a finding: the guess is as likely wrong as the server.

Negative testing outcome classes are defined at the top of `src/negative.ts`.
The useful distinction is between `rejected_named` (an agent can correct itself)
and everything else. An answered wrong call is the server's fault only when the
tool's schema forbids it: then it is `invalid-input-accepted`, a warning. When
the schema allows the call (an open schema takes any extra parameter, a text
with no `minLength` may be empty) the server did what it declared, and the
finding is `schema-permits-mistake`, a note about the schema. An empty success
stays a warning either way: it misleads whatever the schema allows. Each case records
`allowed_by_schema`; for older records `allowedBySchema` in `src/negative.ts`
works it out from the kind of mistake.

Before the mistakes of a tool are sent, the correct call is sent once. If it does
not answer with data today, the tool is skipped: an empty answer to a wrong call
means nothing when the right call is empty too.

Pagination probes at most five calls a tool and records counts and flags only.

## Model review

`RUBRIC` in `src/review.ts` is the instruction set, extended by the reader rules of
the target's style guide ([design-target-style.md](design-target-style.md)). Rows naming a tool not in
the batch or a rule not in the rubric are dropped and counted in `dropped_rows`.

Worksheet mode exists because the cheapest capable reviewer is often the coding
agent already in the session, and because it works under `llm.mode` `off`: nothing
is sent by the examiner.

## Eval

The model is offered only tools the gate allows, and each call it makes passes the
gate again. Graders are listed at the top of `src/evals.ts`. Prefer `reference`
over `contains` when the true answer changes over time: the grader fetches it at
grading time.

`--tools` sets how the tools are offered, because clients differ and a listing
can work for one kind and not the other:

- `search`, the default: the model sees each tool's name and the first sentence
  of its description, and one function, `search_tools`, that returns full
  definitions. A returned tool is loaded and can be called from the next turn.
  This is how a client handles a large catalogue. The search is model-free
  (`searchTools` in `src/evals.ts`), so a miss is about the listing's words. What
  the model can go on before a search is a name and one sentence, which is where
  tools that read alike get confused.
- `all`: every definition with every request, in a fixed order, so an endpoint
  with a prompt cache reads the listing from it after the first turn. The cost
  grows with the catalogue and the number of turns.

A run records its mode, each search and what it loaded, and whether an expected
tool was among them. Input the endpoint reports as read from its cache is
recorded apart and counts a tenth against `llm.max_tokens_per_run`. Compare
modes on separate dates or endpoints: `summary` pools the runs of one file.

### Through an agent harness

`src/harness.ts` lets a coding agent's command line do the model's part, so that
no model key is needed. For the review, `asModel` gives the harness the face of
a model endpoint: `review.run` asks it the same batches, each a fresh run with
no tools, and applies the same checks to what comes back. A first form had the
harness fill in the worksheet with file tools; that let text in a listing reach
any file of the machine, and nothing checked which tools it had judged. For
the eval, `serve` is an MCP server over stdio that the harness gets as its only
server: it lists the tools the gate allows, forwards each call through
`Session.request`, and records the run in the same file and with the same keys
as `evals.run`. One process is one run of one task.

Two tools of the server's own frame a run. The harness reads the task from
`examiner_task` and hands the answer to `examiner_answer`, which grades and
writes the record. That way the prompt the harness is started with is the same
for every task, and the answer does not have to be fished out of the harness's
output. A harness that stops without answering leaves a record with the outcome
`no_answer` and the calls it made.

A rubric is graded by the harness too: `asModel` again, a fresh run with no
tools that reads the question, the rubric and the answer, as the judge model
does on the other path. It does not see the tool results, so a rubric about
faithfulness to them cannot be judged well by either.

What this path cannot do: count tokens, or hold the harness's own behaviour still. Its system prompt, its tool
search and its handling of long results are part of what is measured, and they
change with the harness's version. The record carries `tools_mode: "harness"`,
the harness name, the client name it sent at `initialize`, and
`started_in_repository`: a harness started inside this repository can read its
instruction files and `tasks.json` with the expected answers, so such a run does
not count. Do not pool such
runs with those of a model endpoint.

`review --harness` and `eval --harness` start the harness themselves: `LAUNCH`
in `src/harness.ts` holds the command lines of the built-in ones, each run gets
a new empty directory, and the prompt goes in on standard input. What a harness
prints is not kept, because it is result content. After each eval run the
record file is checked, since a harness can exit 0 without having reached the
server. The Agent Skills under `skills/` describe the same by hand, for a
harness that is not built in or a run someone wants to drive themselves.

`--no-skills` runs without the target's skills in the system prompt. Running both
ways measures what the skills are worth, which is also a measure of what the
listing fails to say.

## The report

`report.build` in `src/report.ts` writes one self-contained page. The choices
behind it:

- The grade (`grade` in `src/report.ts`) counts the tools with a measured error
  or warning over all measured areas. Two earlier forms were too kind: the mean
  of the areas let a clean protocol area lift the stub to a B, and the weakest
  area with a warning at half weight gave a B to a server where a third of the
  tools had a problem, because each area flags other tools. It is
  built from measurements only, so two reviewers cannot give one server two
  grades; the review and the eval get a letter beside it. Tools are the unit,
  not findings, so one rule firing on every tool of a large server does not
  count a hundred times, and the share keeps servers of different size comparable.
- The command shown for the review and the eval is read back from their records
  (`madeWith`), so it names the harness and model that made them.
- A reader who is new to the tool starts at the top, so the page opens with what
  ran and what to do next, and the detail follows.
- Findings are grouped by level, then by severity and rule, one row per rule. A
  listing of a hundred tools raises the same rule dozens of times; a row per
  finding buries the few rules that matter.
- The text of a row comes from `EXPLAIN` in `src/rules.ts`: why it matters, what
  the server's owner changes (`fix`), what someone who only uses the server does
  (`use`). A finding's own message is the fact seen on one tool.
- `report.stages` calls a stage "not run" when it ran but the policy let it call
  nothing. A stage that learned nothing must not read as a pass. For the same
  reason a stage without findings reads "none found", the snapshot reads "listing
  stored for the other stages", and conformance is "partly" when one of its checks
  was skipped.
- Text on the page is short: a count, a state, one line. What a stage does is the
  hover text of its name in "What ran". A longer explanation belongs on
  `docs/report.html`, which the page links to with "How to read this".
- Style violations have their own part and their own count. A guide is a
  convention; counted as errors, its rules would drown the measured defects.
- "Tool overlap" is one table with the measured signal (`tools-read-alike`) and
  the judged one (`tool-overlap`, and style rules marked `"signal": "overlap"`)
  per tool. Neither is shown as the truth: the text says what each cannot see.
  A reviewer records faults, so a tool it does not name has no reason. The
  review therefore has a second pass, `judgePairs` in `src/review.ts`: for each
  pair from `lint.alike` it asks for a verdict (`VERDICTS`) and one sentence.
  These are stored as `pairs` in `judgements.json` and shown in the judged
  column. They are not findings: a verdict of `overlap` or `variants` moves the
  tool to "both" in the table and counts nowhere else. `variants` exists so
  that two questions stay apart: whether an agent can tell two tools apart, and
  whether they are one tool written once per object. Without it a pair was
  called distinct and also named by a merge rule of the style guide.
- The summary cards are links to the part that holds their detail. A severity
  card also sets the findings filter to that severity.
- `report.steps` derives the next steps from the data: what to act on, what is
  missing from the analysis, how to keep it current. A new kind of gap in the
  data gets a step there, not a paragraph in the README.
- Severity and stage state are shown as a shape and a word, never colour alone.
  The status colours are for the bars; each bar has a legend with counts and a
  table beside it.
- The filter is the only script. Without scripts the page is complete, the
  toolbar is hidden and the cards are plain links.

## Adding a rule

1. Raise it in the stage's `findings` function, or as an entry in `RULES` for a
   static rule. The message states what was seen; evidence holds the names or
   values, so the message does not repeat their count.
2. An entry in `EXPLAIN` in `src/rules.ts`. `report` prints the rule ids that
   have none.
3. A planted defect in `examples/stub-server.ts` that it finds.

## Adding a stage

1. A module with `run` and `findings`; records under `target.dataDir(date, [stage, endpoint])`.
2. An entry in `STEPS` in `src/cli.ts` and a line in `USAGE`.
3. A call in `report.collect` with its own key in `byStage`, a row in
   `report.stages`, a step in `report.steps` for when it has not run, and a
   section in `report.build` if it has numbers worth a table.
4. An `EXPLAIN` entry for each rule it raises.
5. A planted defect in `examples/stub-server.ts` that it finds.
