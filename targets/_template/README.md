# TARGET_ID

One or two sentences: which server this is, whose it is, and which account or
tenant the examiner uses.

## Use

Read `policy.md` first. It says what may be called and why.

```
./mcp-examiner policy TARGET_ID      # what is allowed, tool by tool
./mcp-examiner run TARGET_ID         # the mechanical stages, then a report
./mcp-examiner report TARGET_ID      # build the report again from the stored records
```

Say here what a run needs before it works: a login, a network, a program on the
path. Say which stages the policy leaves out, such as tool calls or a model.

## Files

| File        | Role                                                                     |
|-------------|--------------------------------------------------------------------------|
| `policy.md` | what the examiner may do here, enforced, and the reasons in prose        |
| `skills/`   | what is known about using the server: fixtures for smoke, tasks for eval |

Output lands in `out/TARGET_ID/`: `snapshots/`, `data/<date>/` and `reports/`.
