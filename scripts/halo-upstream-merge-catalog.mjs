#!/usr/bin/env node
// Three-way merge of a GT translation catalog for the Halo upstream sync, by key.
// Usage: halo-upstream-merge-catalog.mjs <ancestor|-> <halo> <upstream>; writes the merge to stdout.
// Each entry keeps the exact text one side formatted, so the result stays oxfmt-clean. When both
// sides changed one key differently, Halo wins. Exits non-zero on anything that is not a catalog.
import * as NodeFS from "node:fs";

const ENTRY = /^ {2}"((?:[^"\\]|\\.)*)": /;

function parse(path) {
  if (path === "-") return { order: [], entries: new Map() };
  const text = NodeFS.readFileSync(path, "utf8");
  const lines = text.split("\n");
  if (lines[0] !== "{" || lines.at(-1) !== "" || lines.at(-2) !== "}")
    throw new Error(`${path}: not a catalog`);
  const order = [];
  const entries = new Map();
  let key = null;
  let chunk = [];
  const flush = () => {
    if (key === null) return;
    chunk[chunk.length - 1] = chunk.at(-1).replace(/,$/, "");
    entries.set(key, chunk.join("\n"));
    order.push(key);
  };
  for (const line of lines.slice(1, -2)) {
    const match = ENTRY.exec(line);
    if (match) {
      flush();
      key = JSON.parse(`"${match[1]}"`);
      if (entries.has(key)) throw new Error(`${path}: duplicate key ${key}`);
      chunk = [line];
    } else if (key === null) {
      throw new Error(`${path}: unexpected line before the first entry`);
    } else {
      chunk.push(line);
    }
  }
  flush();
  const rebuilt = render(order, entries);
  if (JSON.stringify(JSON.parse(rebuilt)) !== JSON.stringify(JSON.parse(text))) {
    throw new Error(`${path}: entries do not round-trip`);
  }
  return { order, entries };
}

function render(order, entries) {
  if (order.length === 0) return "{}\n";
  return `{\n${order.map((key) => entries.get(key)).join(",\n")}\n}\n`;
}

const [ancestorPath, haloPath, upstreamPath] = process.argv.slice(2);
if (!upstreamPath)
  throw new Error("usage: halo-upstream-merge-catalog.mjs <ancestor|-> <halo> <upstream>");
const ancestor = parse(ancestorPath);
const halo = parse(haloPath);
const upstream = parse(upstreamPath);

const merged = new Map();
for (const key of new Set([...ancestor.order, ...halo.order, ...upstream.order])) {
  const base = ancestor.entries.get(key);
  const ours = halo.entries.get(key);
  const theirs = upstream.entries.get(key);
  let value;
  if (ours === theirs || theirs === base) value = ours;
  else if (ours === base) value = theirs;
  else value = ours ?? theirs;
  if (value !== undefined) merged.set(key, value);
}

const order = upstream.order.filter((key) => merged.has(key));
const placed = new Set(order);
let anchor = null;
for (const key of halo.order) {
  if (!merged.has(key)) continue;
  if (placed.has(key)) {
    anchor = key;
    continue;
  }
  order.splice(anchor === null ? 0 : order.indexOf(anchor) + 1, 0, key);
  placed.add(key);
  anchor = key;
}
for (const key of merged.keys()) if (!placed.has(key)) order.push(key);

const output = render(order, merged);
JSON.parse(output);
process.stdout.write(output);
