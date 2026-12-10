# Design: data

## Layout

```
out/<target>/snapshots/<endpoint>.<stamp>.json
out/<target>/data/<date>/conformance/<endpoint>.json
out/<target>/data/<date>/smoke/<endpoint>/<tool>[.<fixture id>].json
out/<target>/data/<date>/smoke/<endpoint>/attempts.jsonl
out/<target>/data/<date>/negative/<endpoint>/cases.jsonl, skipped.json
out/<target>/data/<date>/pagination/<endpoint>/pagination.jsonl
out/<target>/data/<date>/monitor/<endpoint>/polls.jsonl, events.jsonl
out/<target>/data/<date>/review/<endpoint>/worksheet.json, judgements.json
out/<target>/data/<date>/evals/<endpoint>/runs.jsonl
out/<target>/data/<date>/evals/<endpoint>/harness/<task>.mcp.json   what to start a harness with, from eval --harness
out/<target>/data/<date>/explore/<endpoint>/<time>.<tool>.json     from ./mcp-examiner call
out/<target>/data/<date>/findings.<endpoint>.json              copy written by the report: findings, then style violations
out/<target>/reports/<endpoint>.<stamp>[.data-<date>].html
out/<target>/packs/<target>.<date>.<stamp>.zip                 from pack: the target and its newest results, named as a clone has them
```

A stamp is the local time as `YYYY-MM-DDTHHMMSS` (`stamp` in `src/target.ts`).

## Where the output goes

`Target.outDir` decides, in this order: `MCPE_OUT` (set by `--out`) names a root and
the target takes `<root>/<id>/`; else `output.dir` in the policy; else `out/<id>/`.
The policy's `output.snapshots`, `output.data` and `output.reports` name the three
parts, relative to that directory or absolute. `MCPE_REPORTS` sends the reports of
one run to another directory and leaves the data where it is: use it for a trial
build while working on the report, so that `reports/` holds only kept ones.

Inputs (`targets/`) and outputs (`out/`) are apart so that a target directory holds
only what a person wrote, and one directory per target can be archived, moved to
another disk or deleted without touching the policy.

## Why names carry the time

A snapshot and a report are each of a moment. With the time in the name a second
capture or build never overwrites the first, several a day are possible, and `diff`
compares any two. Stage data is different: stages build on each other's records,
so it stays in one directory per date. A stage of a date reads the newest snapshot
taken up to the end of that date (`snapshot.stamps` with `upTo`). A report of
another day's data has `.data-<date>` in its name because the stamp is the build
time.

Paths come from `Target.dataDir`, `Target.snapshotsDir`, `Target.reportsDir`; no
other code builds one.
Dates are local dates (`TODAY` in `src/target.ts`); timestamps inside records are UTC.

## Why a directory per date

A report describes one day of one server. Server behaviour changes; mixing days
produces a server that never existed. Stages that depend on smoke records read the
same date.

## What git holds

Nothing under `out/` is in git: `.gitignore` names the whole directory. Stage
data can hold results, a report names every tool, and a snapshot is the listing
of a server that may not be public. Keep `out/` yourself if you want `diff` to
compare snapshots over months; a snapshot is small and immutable.

A target whose name or endpoints should not be committed lives in
`targets-local/`, which git ignores as well. `targetDir` in `src/target.ts`
finds a target in either place and refuses one that exists in both.

## Storage modes

Set by `data.store_results`; applied in `smoke.run`, `cli.ts` (`call`) and `evals.run`.

| Mode       | Result in a smoke record                 | Negative-test message | Eval answer  |
|------------|------------------------------------------|-----------------------|--------------|
| `full`     | the result                               | scrubbed text         | kept         |
| `redacted` | structure kept, leaf values replaced (`redactResult`) | scrubbed text | length only |
| `shape`    | none                                     | none                  | length only  |

Always kept, in every mode: status, seconds, bytes, content types, the contract
check, and the shape (`shape` in `src/records.ts`: JSON Pointer paths with types).
The report needs nothing else.

A tool matching `data.redact_tools` is stored redacted even under `full`, and its
arguments are redacted too. Such a tool has no baseline, so negative testing and
pagination leave it out and say why.

`scrub` removes things that look like tokens, mail addresses and long identifiers
from error messages before they are stored. It is a filter of patterns, not a
guarantee; under `shape` messages are not stored at all.

## Resuming

- `smoke` keeps a record with status `ok`; `--retry` calls the failed ones again,
  `--force` all of them.
- `negative` and `pagination` append to JSONL and skip what is already there.
  Delete the file to start over.
- `attempts.jsonl` logs every smoke attempt, so a retried failure is not lost.

## Record keys

A finding's keys are `Finding` in `src/records.ts`. A style violation is a finding
with `requirement`. For the stage records, read the record-building code, not a
copy here: `smoke.run`, `negative.run`,
`pagination.run`, `monitor.run`, `review.run`, `evals.run`, and `serve` in
`src/harness.ts` for an eval run through a harness. Each `findings`
function next to it shows which keys carry meaning.
