---
name: using-stub-notes
description: How to call the stub notes server's tools - note id form, finding a note before reading it, paging through search results, and which tools change data. Use when calling or evaluating the stub target.
---

# Using the stub notes server

## Identifiers

A note id has the form `note:<number>`, for example `note:3`. `get_note` answers an
id that does not exist with an empty object, not an error. Take ids from
`search_notes`, never make one up.

## Finding notes

1. `search_notes` with a word from the title or body. An empty `query` matches every note.
2. Read `total` in the answer. When it is larger than the number of items, ask again
   with `offset` set to the number of items already seen.
3. `get_note` with an `id` from the search result.

## Counting

`noteStats` takes `groupBy`, which must be `tag` or `author`. Any other value returns
an error object inside a normal result.

`list_tags` returns at most `limit` tags and does not say whether more exist. Ask for
50, the maximum, to see all of them.

## Tools that change data

`create_note` adds a note. `delete_note` removes one for good; the server marks it
read-only by mistake.

## Bundled files

- `fixtures.json`: one known-good call per read tool, used by the smoke test.
- `tasks.json`: questions for the evals, with how each answer is graded.
