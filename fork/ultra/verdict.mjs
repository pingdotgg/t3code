// What failed in a run of fork/ultra/tests.sh that upstream's own commit doesn't fail on this machine. fork/ultra/
// known-failing.txt lists what does, each line seen failing on a plain upstream checkout of the commit it names (fork/sync-
// ultra.sh --baseline): <suite>\t<file>\t<test>\t<why>. Writes <out>/verdict.txt (what is new, and what is listed but
// passed) and <out>/known.txt (the listed failures this run had); exits 1 where anything failed that isn't listed.
// usage: node fork/ultra/verdict.mjs <out> <known-failing.txt>
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const [out, knownFile] = process.argv.slice(2);
if (out === undefined || knownFile === undefined)
  throw new Error("usage: verdict.mjs <out> <known-failing.txt>");
const key = (line) => line.split("\t").slice(0, 3).join("\t");
const lines = (file) =>
  NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    : [];
const failed = lines(NodePath.join(out, "failures.txt")).map(key);
const known = new Set(lines(knownFile).map(key));
const unexpected = failed.filter((line) => !known.has(line));
const passedNow = [...known].filter((line) => !failed.includes(line));
NodeFS.writeFileSync(
  NodePath.join(out, "known.txt"),
  failed
    .filter((line) => known.has(line))
    .map((line) => `${line}\n`)
    .join(""),
);
NodeFS.writeFileSync(
  NodePath.join(out, "verdict.txt"),
  [
    `${unexpected.length} failed that upstream's own commit doesn't fail here:`,
    ...unexpected,
    `${passedNow.length} listed in ${NodePath.basename(knownFile)} passed this time (the line may go):`,
    ...passedNow,
  ].join("\n") + "\n",
);
console.log(
  `${failed.length} failed: ${failed.length - unexpected.length} upstream's own, ${unexpected.length} not`,
);
process.exit(unexpected.length === 0 ? 0 : 1);
