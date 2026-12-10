# Design: target style guide

A target can carry its owner's rules for what a model sees. The examiner checks
them and the report shows, rule by rule, what holds. The code is `src/style.ts`;
`targets/stub/style.md` is the worked example.

## What belongs in a style file

A rule belongs when it can be checked by looking at what a model sees: the
listing, a result, an error. That test keeps out what a style guide tends to
collect: process (who approves, what blocks a release), architecture (gateways,
entitlement), dated evidence, and copies of other documents. Those cannot be
seen from outside, so a report could never say whether they hold.

## Format

`targets/<id>/style.md` is built like `policy.md`: JSON front matter between
`---json` and `---`, then the guide as prose for people. The file is optional.

```json
{
  "schema": 1,
  "name": "shown in reports",
  "source": "https://example.com/the-guide-this-was-written-from",
  "tool_name_strip": "^[a-z0-9-]+__",
  "rules": [
    { "id": "name-length", "level": "must", "check": "tool-name-max", "max": 64,
      "title": "...", "why": "...", "fix": "..." }
  ]
}
```

- `questionable` is optional: a sentence on why the rule, or its level, is in
  doubt. A guide is written before it is tested, and this is where a review of
  it is recorded, next to the rule. The rule is checked as before. The report
  marks it, prints the reason, lists such rules in their own table and counts
  their violations apart within the level. The mark is removed by deciding:
  change the rule or its level, or drop the doubt.
- `signal` is optional. `"signal": "overlap"` marks a rule whose violations say
  that two tools overlap; the report's "Tool overlap" part counts them as judged.
- `id` is kebab-case and unique. A finding carries the rule id `style-<id>`.
- `level` is the guide's own level: `must`, `should` or `may`. A rule that fails
  gives a style violation: a finding with `requirement` set to the level. Its
  severity is always `note`, and `report.collect` keeps violations in
  `violations`, never in `findings`. They are not errors or warnings, because a
  guide is a convention: a tool name in another form breaks nothing by itself.
- `title`, `why` and `fix` are what the report prints for the rule. They are in
  the target because `src/rules.ts` may not know a server.
- `check` names a generic check; the other keys are that check's data. The
  checks and the keys each takes are `CHECKS` in `src/style.ts`, and `load`
  rejects an unknown check or key.
- `tool_name_strip` removes a gateway's namespace before the name rules look at
  a name. The length rule counts the whole name.
- `source` is optional: the http or https address of the document the guide was
  written from. The report links to it from the style guide part.

## How a rule is checked

`style.how` gives one of five, and the report prints it for every rule:

| How         | From                                           | Finding level   |
|-------------|------------------------------------------------|-----------------|
| listing     | the snapshot                                   | `static`        |
| calls       | the smoke records: shapes and sizes            | `dynamic`       |
| other rules | findings of the examiner's own rules (`adopt`) | as the original |
| reader      | a question added to the review rubric          | `model-review`  |
| not checked | nothing yet (`none`)                           | no finding      |

- The checks on results read the stored shape, so they work under `shape`
  storage and never need result content.
- `adopt` takes up findings of the listed examiner rules as violations of the
  guide. The examiner's findings stay where they are with their own severity:
  the defect is an error or warning by measurement and a violation by the guide.
- A `reader` rule becomes a rubric row (`review.rubricFor`). What the reviewer
  raises on it is a style violation at the guide's level: `review.findings` sets
  `requirement`, and `report.collect` moves it from the review to the style
  guide. It keeps level `model-review` and the reviewer as source, as every
  judgement does. A reader rule counts as checked
  only when `judgements.json` lists it under `rules`.
- `none` keeps a rule in the guide that has no check. The report counts it as
  not checked, which is not a pass.

## Adding a check

1. An entry in `CHECKS` with its keys and how it is checked, and a case in `check`.
2. Validation of its keys in `load`.
3. A rule in `targets/stub/style.md` that the stub server breaks.
