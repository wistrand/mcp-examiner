// pack: the zip is readable, and its names put the target and its output where a clone looks for them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { zip } from "../src/pack.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Reads a zip by its central directory, checking each file against its CRC-32. */
function unzip(archive: Buffer): Map<string, Buffer> {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "no end record");
  const count = archive.readUInt16LE(end + 10);
  const out = new Map<string, Buffer>();
  let at = archive.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    assert.equal(archive.readUInt32LE(at), 0x02014b50);
    const method = archive.readUInt16LE(at + 10), crc = archive.readUInt32LE(at + 16), packed = archive.readUInt32LE(at + 20), size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28), local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    assert.equal(archive.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const body = archive.subarray(start, start + packed);
    const data = method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body);
    assert.equal(data.length, size, name);
    assert.equal(zlib.crc32(data), crc, name);
    out.set(name, data);
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
  }
  return out;
}

test("zip: what goes in comes out, compressed or stored", () => {
  const parts = [
    { name: "a/text.txt", data: Buffer.from("same words ".repeat(500)), modified: new Date() },
    { name: "a/empty", data: Buffer.alloc(0), modified: new Date() },
    { name: "noise.bin", data: zlib.deflateRawSync(Buffer.from("x".repeat(4000))), modified: new Date() },
    { name: "names/åäö.md", data: Buffer.from("# é"), modified: new Date() },
  ];
  const archive = zip(parts);
  assert.ok(archive.length < 2000, "the repeated text is compressed");
  const read = unzip(archive);
  assert.deepEqual([...read.keys()], parts.map((p) => p.name));
  for (const p of parts) assert.ok(read.get(p.name)!.equals(p.data), p.name);
});

test("pack: a target and its output, named as a clone has them", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "mcpe-pack-"));
  try {
    const cli = (...args: string[]) => execFileSync(process.execPath, [path.join(root, "src", "cli.ts"), ...args, "--out", out], { cwd: root, encoding: "utf8" });
    cli("run", "stub", "--steps", "snapshot,lint,report");
    // What a harness run was started with names paths of this machine, and stays behind.
    const day = fs.readdirSync(path.join(out, "stub", "data"))[0]!;
    fs.mkdirSync(path.join(out, "stub", "data", day, "evals", "main", "harness"), { recursive: true });
    fs.writeFileSync(path.join(out, "stub", "data", day, "evals", "main", "harness", "task.mcp.json"), "{}");
    const said = cli("pack", "stub");
    const file = fs.readdirSync(path.join(out, "stub", "packs")).map((f) => path.join(out, "stub", "packs", f))[0]!;
    assert.match(said, /-> .*stub\.\d{4}-\d{2}-\d{2}\.\S+\.zip/);
    const names = [...unzip(fs.readFileSync(file)).keys()];
    assert.ok(names.every((n) => !n.startsWith("/") && !n.split("/").includes("..")), "every name stays inside the clone");
    assert.ok(names.every((n) => n.startsWith("targets/stub/") || n.startsWith("out/stub/")), names.join(" "));
    for (const want of ["targets/stub/policy.md", "targets/stub/README.md", "out/stub/pack.json"]) assert.ok(names.includes(want), want);
    // The pack's own readme is first, and where it replaces no file of a clone.
    assert.equal(names[0], "out/stub/README.md");
    assert.match(unzip(fs.readFileSync(file)).get("out/stub/README.md")!.toString(), /Unpack this zip at the root of the clone/);
    assert.equal(names.filter((n) => /^out\/stub\/snapshots\/main\..+\.json$/.test(n)).length, 1);
    assert.equal(names.filter((n) => /^out\/stub\/reports\/main\..+\.html$/.test(n)).length, 1);
    assert.ok(names.some((n) => n.startsWith(`out/stub/data/${day}/`)));
    assert.ok(!names.some((n) => n.includes("/harness/")));
    assert.ok(unzip(fs.readFileSync(file)).get("targets/stub/policy.md")!.equals(fs.readFileSync(path.join(root, "targets", "stub", "policy.md"))));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
