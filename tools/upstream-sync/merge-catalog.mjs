#!/usr/bin/env node
// Git merge driver for gt catalogs: merge-catalog.mjs %O %A %B (base, ours = result, theirs).
// A key only one side changed takes that side's value; a key both changed keeps ours (the fork's
// deliberate edit). `gt generate` later drops unused keys. Order follows theirs.
import * as NodeFS from "node:fs";

const [basePath, oursPath, theirsPath] = process.argv.slice(2);
if (!basePath || !oursPath || !theirsPath) {
  console.error("usage: merge-catalog.mjs <base> <ours> <theirs>");
  process.exit(2);
}

const read = (path) => {
  const text = NodeFS.readFileSync(path, "utf8");
  if (text.trim() === "") return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

const base = read(basePath);
const ours = read(oursPath);
const theirs = read(theirsPath);
// Not a catalog (or already holds conflict markers): leave it to a person.
if (base === null || ours === null || theirs === null) process.exit(1);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const has = (object, key) => Object.hasOwn(object, key);

const merged = {};
const keys = [...Object.keys(theirs), ...Object.keys(ours).filter((key) => !has(theirs, key))];
for (const key of new Set([...keys, ...Object.keys(base)])) {
  const inBase = has(base, key);
  const oursChanged = inBase ? !has(ours, key) || !same(ours[key], base[key]) : has(ours, key);
  const pick = oursChanged ? ours : theirs;
  if (has(pick, key)) merged[key] = pick[key];
  else if (
    oursChanged &&
    !has(ours, key) &&
    has(theirs, key) &&
    inBase &&
    !same(theirs[key], base[key])
  ) {
    // We deleted a key upstream edited: keep the edit, generation prunes it if unused.
    merged[key] = theirs[key];
  }
}

NodeFS.writeFileSync(oursPath, `${JSON.stringify(merged, null, 2)}\n`);
