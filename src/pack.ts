/**
 * pack: one zip of a target and its newest results, named as the files are named in a clone of this
 * repository. Unpacked at the root of a clone, the target is where the examiner looks for targets and its
 * snapshots, records and report are where the examiner looks for that target's output, so the report can be
 * opened, built again from the records, or the stages run again.
 *
 * Packed: the target's directory; per endpoint the two newest snapshots up to the date (the second is what
 * diff compares with); the records of the date; per endpoint the newest report of the date.
 * Left out: login state, which is never under the repository; older dates, snapshots and reports; and the
 * files a harness run was started with, which name paths of this machine.
 *
 * The zip is written here, with node:zlib, because the examiner has no runtime dependency.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { now } from "./records.ts";
import * as snapshot from "./snapshot.ts";
import { ROOT, TargetError, stamp } from "./target.ts";
import type { Target } from "./target.ts";

export interface Entry {
  /** The path in the zip: relative, with forward slashes. */
  name: string;
  file: string;
}

const walk = (dir: string, skip: (rel: string) => boolean, base = dir): string[] =>
  !fs.existsSync(dir) ? [] : fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((e) => {
    const file = path.join(dir, e.name), rel = path.relative(base, file).split(path.sep).join("/");
    if (skip(rel)) return [];
    return e.isDirectory() ? walk(file, skip, base) : e.isFile() ? [file] : []; // a link is not followed
  });

/** The dates that have records of a stage, oldest first. A date with only the copy of the findings that a report build leaves does not count. */
export function dates(target: Target): string[] {
  const dir = path.dirname(target.dataDir("0000-00-00", [], false));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && fs.statSync(path.join(dir, d)).isDirectory()
    && fs.readdirSync(path.join(dir, d), { withFileTypes: true }).some((e) => e.isDirectory())).sort();
}

/** Where a clone without MCPE_OUT looks for this target's output, as a path from its root: the policy's output.dir, or out/<id>. */
export function home(target: Target): string {
  return target.policy.output.dir ? inRoot(path.resolve(ROOT, target.policy.output.dir)) : `out/${target.id}`;
}

function inRoot(file: string): string {
  const rel = path.relative(ROOT, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new TargetError(`${file} is outside the repository, so a pack cannot say where it belongs in a clone`);
  return rel.split(path.sep).join("/");
}

/** What a pack of the date holds, and under which names. */
export function entries(target: Target, date: string): Entry[] {
  const out = target.outDir(), base = home(target);
  const inOut = (file: string): string => {
    const rel = path.relative(out, file);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new TargetError(`${file} is outside the target's output directory (the policy's output block puts it there), so a pack cannot restore it`);
    return `${base}/${rel.split(path.sep).join("/")}`;
  };
  const list: Entry[] = walk(target.dir, () => false).map((file) => ({ name: inRoot(file), file }));
  const reports = target.reportsDir();
  for (const endpoint of Object.keys(target.policy.endpoints)) {
    for (const at of snapshot.stamps(target, endpoint, date).slice(-2)) {
      const file = snapshot.pathFor(target, endpoint, at);
      list.push({ name: inOut(file), file });
    }
    // A report's name carries the time it was built, and the date of its records when that is another day.
    const named = new RegExp(`^${endpoint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(\\d{4}-\\d{2}-\\d{2})T\\d{6}(?:\\.data-(\\d{4}-\\d{2}-\\d{2}))?\\.html$`);
    const mine = !fs.existsSync(reports) ? [] : fs.readdirSync(reports).filter((f) => {
      const m = named.exec(f);
      return m !== null && (m[2] ?? m[1]) === date;
    }).sort();
    if (mine.length) list.push({ name: inOut(path.join(reports, mine.at(-1)!)), file: path.join(reports, mine.at(-1)!) });
  }
  const data = target.dataDir(date, [], false);
  // evals/<endpoint>/harness/ holds the files a harness was started with: paths of this machine, of no use on another.
  for (const file of walk(data, (rel) => /^evals\/[^/]+\/harness$/.test(rel))) list.push({ name: inOut(file), file });
  return list;
}

const DOS = (d: Date): [number, number] => [
  (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
];

/** A zip archive of the parts: deflate, UTF-8 names, no zip64. */
export function zip(parts: { name: string; data: Buffer; modified: Date }[]): Buffer {
  if (parts.length > 0xffff) throw new TargetError("too many files for one pack");
  const chunks: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name, "utf8");
    const packed = zlib.deflateRawSync(part.data, { level: 9 });
    const stored = packed.length >= part.data.length; // already compressed, or empty
    const body = stored ? part.data : packed;
    const [time, day] = DOS(part.modified);
    // version, flags (bit 11: the name is UTF-8), method, time, date, crc-32, packed size, size, name length, extra length
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x0800, 2);
    fields.writeUInt16LE(stored ? 0 : 8, 4);
    fields.writeUInt16LE(time, 6);
    fields.writeUInt16LE(day, 8);
    fields.writeUInt32LE(zlib.crc32(part.data), 10);
    fields.writeUInt32LE(body.length, 14);
    fields.writeUInt32LE(part.data.length, 18);
    fields.writeUInt16LE(name.length, 22);
    fields.writeUInt16LE(0, 24);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), fields, name, body]);
    // central record: made by, the same fields, comment length, disk, internal and external attributes, offset of the local record
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from([0x50, 0x4b, 0x01, 0x02, 20, 0]), fields, tail, name]));
    chunks.push(local);
    offset += local.length;
    if (offset > 0xffffffff) throw new TargetError("the pack would be larger than a plain zip can be");
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}

/** Writes the pack of the date and returns where, and what it holds. */
export function run(target: Target, date: string): { file: string; files: number; bytes: number; date: string; reports: number } {
  const list = entries(target, date);
  const base = home(target);
  if (!list.some((e) => e.name.startsWith(`${base}/`))) throw new TargetError(`${target.id} has no snapshot, record or report up to ${date}; run a stage first, or name a date that has records with --date`);
  const note = {
    packed_at: now(), by: "mcp-examiner", target: target.id, date,
    unpack: "at the root of a clone of mcp-examiner: the target and its output land where the examiner looks for them",
    not_packed: "login state, older dates, and the files a harness run was started with",
    files: list.map((e) => e.name),
  };
  const parts = [
    ...list.map((e) => ({ name: e.name, data: fs.readFileSync(e.file), modified: fs.statSync(e.file).mtime })),
    { name: `${base}/pack.json`, data: Buffer.from(JSON.stringify(note, null, 1) + "\n"), modified: new Date() },
  ];
  const file = path.join(target.packsDir(), `${target.id}.${date}.${stamp()}.zip`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = zip(parts);
  fs.writeFileSync(file, bytes);
  return { file, files: parts.length, bytes: bytes.length, date, reports: list.filter((e) => e.name.endsWith(".html")).length };
}
