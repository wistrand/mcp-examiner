---
name: using-aws-knowledge-tools
description: Which of the AWS Knowledge tools to start with, the name prefix, and how search and read relate. Use when calling or evaluating the AWS Knowledge MCP server.
---

# Using the AWS Knowledge tools

From the listing of 2026-12-09. No tool was called to write this.

- Every tool name starts with `aws___` (three underscores). Descriptions refer to
  the other tools without the prefix: `search_documentation` there means
  `aws___search_documentation`.
- Start with `aws___search_documentation`: `search_phrase`, an optional `limit`
  and `topics`. Its description says the results already hold text of the page,
  so `aws___read_documentation` is for when the whole page is needed.
- `aws___list_regions` takes no arguments. `aws___get_regional_availability`
  takes regions and a `resource_type`, and pages with `next_token`.
- `aws___retrieve_skill` returns a named skill document, or one `file` of it.
- No tool declares an output schema.
