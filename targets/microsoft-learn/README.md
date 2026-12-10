# microsoft-learn

The public Microsoft Learn MCP server: documentation search, no login. An example of a
target where no tool may be called.

## Use

```
./mcp-examiner run microsoft-learn      # snapshot, lint, conformance and a report
./mcp-examiner report microsoft-learn   # build the report again
```

- `calls.mode` is `none`: the examiner lists the tools and never calls one, so the
  dynamic stages have nothing to do. The grade comes from the listing alone.
- `llm.mode` is `off`: no listing goes to a model. `review microsoft-learn --worksheet`
  writes a worksheet a person can fill in.
- It needs the network. `policy.md` says what would have to change before a call
  is allowed.

## Files

| File        | Role                                                                     |
|-------------|--------------------------------------------------------------------------|
| `policy.md` | what the examiner may do here, enforced, and the reasons in prose        |
| `skills/`   | what is known about using the server: fixtures for smoke, tasks for eval |

Output lands in `out/microsoft-learn/`: `snapshots/`, `data/<date>/` and `reports/`.
