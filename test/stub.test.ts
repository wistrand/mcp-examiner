// The whole mechanical pipeline against the bundled stub server, compared with the findings it is known to raise.
// When a rule changes on purpose, update the list: node test/stub.test.ts --update
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const expectedFile = path.join(here, "stub-findings.json");

/** Runs the stages into a fresh directory and returns one line per finding: severity, rule, tool. */
function stubFindings(): string[] {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "mcpe-stub-"));
  const mcpe = (...args: string[]) => execFileSync(process.execPath, [path.join(root, "src", "cli.ts"), ...args], { cwd: root, env: { ...process.env, MCPE_OUT: out }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    mcpe("run", "stub", "--steps", "snapshot,conformance,lint,smoke,negative,pagination");
    return mcpe("findings", "stub").trim().split("\n").map((line) => JSON.parse(line)).map((f) => `${f.severity} ${f.rule} ${f.tool ?? "-"}`).sort();
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

if (process.argv.includes("--update")) {
  const lines = stubFindings();
  fs.writeFileSync(expectedFile, JSON.stringify(lines, null, 2) + "\n");
  console.log(`${lines.length} findings -> ${path.relative(root, expectedFile)}`);
} else {
  test("the stub server raises exactly the findings on record", () => {
    assert.deepEqual(stubFindings(), JSON.parse(fs.readFileSync(expectedFile, "utf8")));
  });
}
