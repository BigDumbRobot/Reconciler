// Reads the PTSL.proto descriptor that Pro Tools embeds in libPTSL.dylib and writes
// schema/ptsl-<version>.json: every command ID, and each command's request and response
// fields, enums and messages. This is Avid's own schema, read from the installed app, so the
// translator never guesses a command number or a field name.
//
//   node extract-schema.mjs [path/to/Pro Tools.app] [output dir, default ./schema]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const protobuf = require("protobufjs");
const descriptor = require("protobufjs/ext/descriptor");

const app = process.argv[2] ?? "/Applications/Pro Tools.app";
const lib = readFileSync(`${app}/Contents/Frameworks/libPTSL.dylib`);
const version = execFileSync("defaults", ["read", `${app}/Contents/Info`, "CFBundleShortVersionString"]).toString().trim();

// The serialized FileDescriptorProto starts with name = "PTSL.proto", package = "ptsl" and is
// not length-prefixed: read top-level length-delimited fields (1..14) until they stop parsing.
const start = lib.indexOf(Buffer.from("\x0a\x0aPTSL.proto\x12\x04ptsl", "latin1"));
if (start < 0) throw new Error("PTSL.proto descriptor not found in libPTSL.dylib");
function varint(b, i) {
  let v = 0, s = 0, n = 0;
  for (;;) { if (i + n >= b.length || n > 9) return [-1, -1]; const x = b[i + n++]; v += (x & 0x7f) * 2 ** s; s += 7; if (!(x & 0x80)) return [v, n]; }
}
let end = start;
for (;;) {
  const [tag, tn] = varint(lib, end); if (tn < 0) break;
  const field = Math.floor(tag / 8), wire = tag & 7;
  if (wire !== 2 || field < 1 || field > 14) break;
  const [len, ln] = varint(lib, end + tn); if (ln < 0 || end + tn + ln + len > lib.length) break;
  end += tn + ln + len;
}
const fdp = descriptor.FileDescriptorProto.decode(lib.subarray(start, end));
const set = descriptor.FileDescriptorSet.create({ file: [fdp] });
const root = protobuf.Root.fromDescriptor(set);
const ns = root.lookup("ptsl");

const enums = {};
const messages = {};
function walk(o, prefix = "") {
  for (const child of o.nestedArray ?? []) {
    const full = prefix + child.name;
    if (child instanceof protobuf.Enum) enums[full] = { ...child.values };
    else if (child instanceof protobuf.Type) {
      messages[full] = child.fieldsArray.map((f) => ({ name: f.name, type: f.type, repeated: f.repeated, id: f.id }));
      walk(child, full + ".");
    }
  }
}
walk(ns);

// CommandId allows aliases: every command is listed as "CId_X" and again as "X" with the same
// number. One entry per number, named CId_X.
const byId = new Map();
for (const [name, id] of Object.entries(enums["CommandId"])) {
  if (!byId.has(id) || name.startsWith("CId_")) byId.set(id, name.startsWith("CId_") ? name : `CId_${name}`);
}
const commands = [...byId].map(([id, cid]) => {
  const base = cid.replace(/^CId_/, "");
  const req = messages[`${base}RequestBody`] ? `${base}RequestBody` : null;
  const res = messages[`${base}ResponseBody`] ? `${base}ResponseBody` : null;
  return { cid, id, request: req, response: res };
}).sort((a, b) => a.id - b.id);

const outDir = process.argv[3] ?? "schema";
mkdirSync(outDir, { recursive: true });
// The raw descriptor too: the client encodes and decodes the envelope with Avid's own schema.
writeFileSync(`${outDir}/ptsl-${version}.desc`, lib.subarray(start, end));
const out = `${outDir}/ptsl-${version}.json`;
writeFileSync(out, JSON.stringify({ source: `${app}/Contents/Frameworks/libPTSL.dylib`, proTools: version,
  extractedAt: new Date().toISOString(), commandCount: commands.length, commands, enums, messages }, null, 1) + "\n");
console.log(`${out}: ${commands.length} commands, ${Object.keys(messages).length} messages, ${Object.keys(enums).length} enums`);
