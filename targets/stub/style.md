---json
{
  "schema": 1,
  "name": "Stub notes style guide",
  "rules": [
    { "id": "name-form", "level": "must", "check": "tool-name-parts",
      "pattern": "^[a-z][a-z0-9]*(_[a-z0-9]+)+$",
      "verbs": ["get", "list", "search", "count", "create", "update", "delete", "run"],
      "title": "Tool names are `verb_object` in snake_case",
      "why": "A model picks a tool by its name first. One form and one meaning per verb make the names predictable.",
      "fix": "Rename the tool, starting with one of the listed verbs." },
    { "id": "title-set", "level": "should", "check": "tool-title",
      "title": "Every tool has a readable title",
      "why": "Clients show the title to the person who approves a call.",
      "fix": "Set `title` to the name in plain words." },
    { "id": "parameters-described", "level": "must", "check": "adopt", "rules": ["param-description-missing", "param-description-missing-optional"],
      "title": "Every parameter is described",
      "why": "Without a description the model has only the parameter's name and type to go on.",
      "fix": "Describe what the parameter means and how it changes the result." },
    { "id": "parameter-vocabulary", "level": "must", "check": "parameter-vocabulary",
      "questionable": "One name per concept is worth a MUST. Whether `max_results` is the right name is not settled: `limit` is the more common one.",
      "concepts": [
        { "use": "max_results", "instead_of": ["limit", "size", "page_size", "count"] },
        { "use": "note_id", "instead_of": ["id", "note"] },
        { "use": "group_by", "instead_of": ["grouping"] }
      ],
      "title": "Parameters use the shared vocabulary",
      "why": "One concept under several names makes a model guess which name this tool wants.",
      "fix": "Rename the parameter to the shared name." },
    { "id": "hints-set", "level": "must", "check": "annotations-complete", "hints": ["readOnlyHint", "destructiveHint"],
      "title": "readOnlyHint and destructiveHint are set on every tool",
      "why": "A client treats an unset hint as the dangerous value and asks the person to confirm each call.",
      "fix": "Set both hints on every tool, also where the meaning seems obvious." },
    { "id": "result-identifiers", "level": "should", "check": "result-key-vocabulary",
      "concepts": [{ "use": "note_id", "instead_of": ["id"] }],
      "title": "Results name identifiers as the arguments do",
      "why": "A model copies an identifier from one result into the next call. The same key in both places makes that a plain copy.",
      "fix": "Use the argument's name for the key in the result." },
    { "id": "says-when-not-to-use", "level": "should", "check": "reader",
      "question": "The description does not say when not to use the tool, or what it does not return.",
      "title": "A description says when not to use the tool",
      "why": "A model that knows only what a tool is for uses it for everything nearby.",
      "fix": "Add one sentence on what the tool does not cover." },
    { "id": "timestamps-utc", "level": "must", "check": "none",
      "title": "Timestamps are ISO 8601 in UTC",
      "why": "A model compares and filters dates as text.",
      "fix": "Write every timestamp as ISO 8601 with a Z." }
  ]
}
---

# Stub notes style guide

A small guide for the bundled stub server. It exists to show the format and to
exercise every kind of check; the stub breaks several of its rules on purpose.

The block above is what the examiner checks. Each rule has an id, a level and a
check. The checks and their keys are listed in `CHECKS` in `src/style.ts` and
described in `agent_docs/design-target-style.md`.

A tool that departs from a rule is a style violation, marked with the rule's
level. Violations are counted apart from errors, warnings and notes.

A rule can carry `questionable`: a sentence on why the rule, or its level, is in
doubt. It is still checked; the report marks it and counts its violations apart.
`parameter-vocabulary` is marked that way here.

## Names

- **name-form** (MUST): `verb_object` in snake_case, with one of the listed verbs.
- **title-set** (SHOULD): a readable title on every tool.

## Parameters

- **parameters-described** (MUST): every parameter has a description.
- **parameter-vocabulary** (MUST): `max_results`, `note_id`, `group_by`.

## Annotations

- **hints-set** (MUST): `readOnlyHint` and `destructiveHint` on every tool.

## Results

- **result-identifiers** (SHOULD): a note's identifier is `note_id` in results too.
- **timestamps-utc** (MUST): no check yet.

## Descriptions

- **says-when-not-to-use** (SHOULD): judged by a reader.
