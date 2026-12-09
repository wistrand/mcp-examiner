---
name: using-example-tools
description: Replace with what this skill covers and when to use it, for example "Identifier forms and query syntax of the X server's search tools. Use when calling or evaluating X."
---

# Using the example tools

Rename this directory and the `name` above (lowercase, digits, hyphens). One skill
per body of knowledge: identifiers, a query language, a data model, a workflow.

Write what a caller cannot learn from the tool listing:

- the form of identifiers and where to get one
- which tool to start with for a kind of question, and the order of calls
- values a parameter takes that the schema does not list
- what an empty answer means

## Bundled files

- `fixtures.json`: known-good calls for the smoke test. `save` keeps a value from the
  result by JSON Pointer (RFC 6901); a later call uses it as `${name}`.
- `tasks.json`: questions for the evals. `answer.type` is `contains`, `regex`,
  `reference` (a value fetched now by a call) or `rubric` (judged by a model).

Both files are optional. Delete what is not used.
