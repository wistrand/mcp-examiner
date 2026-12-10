# everything

The MCP reference server `@modelcontextprotocol/server-everything`, started over
stdio with `npx`. A test fixture with no data behind it, and an example of a
target that runs as a local program.

## Use

```
./mcp-examiner run everything      # the mechanical stages, then a report
./mcp-examiner report everything   # build the report again
```

- The first command downloads the package from the npm registry and runs it. Do
  that knowingly; `policy.md` says more.
- `calls.mode` is `read-only`, with the tools that act or run long denied by name.
- `llm.mode` is `off`: no model stage runs.

## Files

| File        | Role                                                                     |
|-------------|--------------------------------------------------------------------------|
| `policy.md` | what the examiner may do here, enforced, and the reasons in prose        |
| `skills/`   | what is known about using the server: fixtures for smoke, tasks for eval |

Output lands in `out/everything/`: `snapshots/`, `data/<date>/` and `reports/`.
