// Reads one line of `./mcp-examiner eval <target> --harness codex` on standard input and prints the
// `codex exec` arguments that give Codex the examiner's server: one argument per line.
// Codex takes an MCP server as TOML values on the command line, and approves MCP tools one by one.
import { readFileSync } from "node:fs";

const plan = JSON.parse(readFileSync(0, "utf8").trim().split("\n")[0]);
const q = (s) => JSON.stringify(String(s)); // a TOML basic string takes the same escapes
const table = (pairs) => `{ ${pairs.join(", ")} }`;
const values = [
  `mcp_servers.examiner.command=${q(plan.command)}`,
  `mcp_servers.examiner.args=[${plan.args.map(q).join(", ")}]`,
  `mcp_servers.examiner.env=${table(Object.entries(plan.env ?? {}).map(([k, v]) => `${k} = ${q(v)}`))}`,
  `mcp_servers.examiner.tools=${table(plan.tools.map((name) => `${q(name)} = { approval_mode = "approve" }`))}`,
];
for (const v of values) console.log(`-c\n${v}`);
