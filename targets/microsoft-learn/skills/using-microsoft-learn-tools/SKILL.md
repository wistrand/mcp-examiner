---
name: using-microsoft-learn-tools
description: Which of the Microsoft Learn documentation tools to start with, and how they chain. Use when calling or evaluating the Microsoft Learn MCP server.
---

# Using the Microsoft Learn tools

From the listing of 2026-12-09. No tool was called to write this.

- Start with `microsoft_docs_search` for a question about a Microsoft product. It
  takes one free-text `query`.
- `microsoft_code_sample_search` is for code: `query`, and an optional `language`.
- `microsoft_docs_fetch` takes the `url` of a Microsoft Learn page and returns it
  as markdown. Use it after a search, on a URL the search returned.
- The two searches declare an output schema; the fetch does not.
