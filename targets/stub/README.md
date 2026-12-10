# stub

The bundled stub notes server, `examples/stub-server.ts`: eight tools with planted
defects and made-up data. It is the target to try the examiner on and the one the
tests use. Nothing to install and no login.

## Use

```
./mcp-examiner run stub                        # the mechanical stages, then a report
./mcp-examiner review stub --harness claude    # a model judges the listing, through an agent harness
./mcp-examiner eval stub --harness claude      # a model solves the tasks with the tools
./mcp-examiner report stub                     # build the report again
```

- The policy allows read-only calls and both model stages, since the data is made up.
- `main` starts the server over stdio. `--endpoint http` reaches one somebody
  started with `node examples/stub-server.ts --http 3917`.
- A change to a rule that moves the stub's findings is recorded on purpose: see
  the conventions in the repository's `CLAUDE.md`.

## Files

| File        | Role                                                                     |
|-------------|--------------------------------------------------------------------------|
| `policy.md` | what the examiner may do here, enforced, and the reasons in prose        |
| `skills/`   | what is known about using the server: fixtures for smoke, tasks for eval |
| `style.md`  | the owner's own rules for the listing, checked by `style`                |

Output lands in `out/stub/`: `snapshots/`, `data/<date>/` and `reports/`.
