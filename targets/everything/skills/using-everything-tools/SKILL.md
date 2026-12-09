---
name: using-everything-tools
description: What the tools of the MCP reference server return and which ones only demonstrate a protocol feature. Use when calling or evaluating the everything server.
---

# Using the everything tools

The server is a test fixture: each tool shows one protocol feature and none
reads real data.

- `echo` returns its `message`. `get-sum` adds `a` and `b`.
- `get-structured-content` takes a `location` (New York, Chicago or Los Angeles)
  and returns made-up weather as structured content with an output schema.
- `get-header-params` returns its `region` argument; it also has an output schema.
- `get-annotated-message`, `get-tiny-image`, `get-resource-links` and
  `get-resource-reference` return content of a particular kind (annotated text,
  an image, resource links, an embedded resource) and nothing to reason about.
- The `trigger-*` tools make the server send a notification or progress to the
  client. Their result only confirms that it was sent.
- Tools for sampling, elicitation and roots appear only when the client declares
  the capability.

## Bundled files

- `fixtures.json`: one working call for each tool with a required argument.
- `tasks.json`: three questions with a fixed answer.
