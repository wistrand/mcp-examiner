# Design: target skills

Knowledge about a target that is not a permission goes into skills under
`targets/<id>/skills/<name>/`, in the Agent Skills format: a directory with a
`SKILL.md` whose YAML front matter has `name` and `description`.

Why skills and not a config file: the knowledge is prose (identifier forms, query
languages, which tool to start with), it is useful to a coding agent working with
the server outside this analyzer, and the format is already understood by agents.
A target's skill directory can be copied into `.claude/skills/` as it is.

Loading is in `Target` in `src/target.ts`. Only `name` and `description` are read
from the front matter, by a line parser that handles `key: value` lines and indented
continuations, not full YAML.

## What uses a skill

| Consumer              | Reads                                   |
|-----------------------|-----------------------------------------|
| `smoke`               | `fixtures.json`                         |
| `negative`, `pagination` | the smoke records the fixtures produced |
| `review`              | the `SKILL.md` bodies, as context for the reviewer |
| `eval`                | `tasks.json`; the bodies in the system prompt unless `--no-skills` |
| a coding agent        | everything                              |

`Target.knowledge()` concatenates the skill bodies. It is sent to a model only by
stages that passed the `llm.mode` check.

## fixtures.json

```
{ "calls": [ { "tool": "...", "id": "optional", "arguments": { }, "save": { "name": "/json/pointer" } } ] }
```

- Calls run in file order, across skills in directory order.
- `save` takes values from the result payload by JSON Pointer (RFC 6901). A list
  of pointers is tried in order, for endpoints that shape the same answer differently. A later
  fixture uses `${name}`; a string that is exactly one reference keeps the value's type.
- `${today}` and `${today-30d}` give the local date, or a date that many days back,
  as `YYYY-MM-DD`, so a fixture with a time window does not go stale.
- `id` distinguishes two fixtures for one tool; it becomes part of the record's file name.
- A fixture for a tool the policy does not allow is recorded as `not_called`. A
  fixture cannot widen the policy.
- A fixture that needs a value an earlier one failed to save is `skipped`.

Why fixtures matter: synthesized arguments are guesses, and a server answers a
guessed identifier with an error or an empty result. Negative testing and
pagination need a call that returns data to start from.

## tasks.json

```
{ "tasks": [ { "id": "...", "prompt": "...", "expect_tools": ["..."], "answer": { "type": "..." } } ] }
```

| `answer.type` | Fields                          | Grader                                              |
|---------------|---------------------------------|-----------------------------------------------------|
| `contains`    | `value`                         | code-based, case-insensitive substring              |
| `regex`       | `value`                         | code-based                                          |
| `reference`   | `tool`, `arguments`, `pointer`  | code-based; the value is fetched at grading time by a gated call |
| `rubric`      | `rubric`                        | model-based                                         |

`expect_tools` feeds tool selection accuracy and is independent of the answer.
A task with no `answer` is run and recorded but not graded.

Write tasks a user of the server would ask, with an answer that can be checked.
Do not put the tool name in the prompt; that removes the selection problem the
eval is there to measure.

## What does not belong in a skill

- Permissions and data handling: the policy.
- Findings of a run: they are recomputed from data.
- Secrets, account names, real customer identifiers.
