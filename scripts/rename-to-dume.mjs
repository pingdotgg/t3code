#!/usr/bin/env node
// Temporary: renames T3 Code / navcode to Dum-E across tracked files. Deleted before merge.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const SKIP =
  /^(\.repos\/|patches\/|third-party-licenses\/|apps\/web\/deps\/|apps\/desktop\/resources\/dmg\/|docs\/superpowers\/|LICENSE$|TRADEMARK\.md$|README\.md$|PLAN\.md$|pnpm-lock\.yaml$|scripts\/rename-to-dume\.mjs$)/;

const KEEP =
  /(?<![A-Za-z0-9+/])(?![A-Za-z0-9+/]*(?:t3tools|t3code|navcode|\bt3\/))[A-Za-z0-9+/]{60,}|\d-t3\.\d|t3\.(?:chat|gg|tools)|T3 (?:Connect|Chat|Tools)|(?:github\.com[/:]|raw\.githubusercontent\.com\/|(?<![\w-]))(?:pingdotgg|t3tools)\/t3code(?![\w-])/g;

const RULES = [
  [/%3At3%3A/g, "%3Adume%3A"],
  [/T3%20Code/g, "Dum-E"],
  [/Namespace T3\b/g, "Namespace Dume"], // PowerShell: a hyphen is not a valid namespace
  [/\[T3\.Env\]/g, "[Dume.Env]"],
  [/\/com\/t3tools\//g, "/com/dume/"],
  [/mount_T3-(?:Cod)?/g, "mount_Dum-E-"],
  [/mount_T3(?=[a-z/])/g, "mount_Dum-E"],
  [/t3dev(?![a-z])/g, "dumeDev"],
  [/__t3(?=(?:[a-z]|ok)(?![a-z]))/g, "__dume_"],
  [/prnvtripathi\/navcode/g, "prnvtripathi/dum-e"],
  [/com\.t3tools\.T3Code/g, "com.dume.App"],
  [/com\.t3tools\.t3code/g, "com.dume.app"],
  [/com\.t3tools(?!\w)/g, "com.dume"],
  [/com\.navcode\.service/g, "com.dume.service"],
  [/snap-shot@t3\.codes/g, "snap-shot@dume"],
  [/app\.t3\.codes/g, "app.dume.invalid"],
  [/(?<![\w.])t3\.codes/g, "dume.invalid"],
  [/@t3tools\//g, "@dume/"],
  [/T3CODE_/g, "DUME_"],
  [/T3-Code/g, "Dum-E"],
  [/T3 Code/g, "Dum-E"],
  [/t3[-_]code(?![a-z])/g, "dume"],
  [/T3Code/g, "Dume"],
  [/t3Code/g, "dume"],
  [/t3code/g, "dume"],
  [/\.navcode/g, ".dume"],
  [/navcode/g, "dume"],
  [/(?<![A-Za-z0-9])T3(?=_)/g, "DUME"],
  [/(?<![A-Za-z0-9_$])T3(?=\.[a-z])/g, "Dume"],
  [/(?<![A-Za-z0-9_$])T3(?![A-Za-z0-9_])/g, "Dum-E"],
  [/(?<![A-Z0-9])T3(?=[A-Z][a-z])/g, "Dume"],
  [/(?<=[a-z])T3(?![A-Za-z0-9])/g, "Dume"],
  [/(?<![A-Za-z0-9])t3(?![0-9a-z])/g, "dume"],
];

// What --check may still find, and why each is safe.
const ALLOWED = [
  /u?int32/i, // number types
  /float32/i, // number types
  /\b(?:evt|msg|tool|toolu|call|ses|prt|req)_\w+/, // recorded provider ids
  /attempt3|edit3_|greet3|Digit3|ext3|fusermount3|out32|st3\b/, // ordinary words ending in t before 3
  /\bbt3kw2qpn\b|\bt3[0-9](?:@|s?\b)|\bt3m(?:10s)?\b|t3dotgg/, // recorded ids, percentages, durations, a sample owner
  /static-rsc-1\/QTOkEL[\w-]+|silentDirect30m|t3_write_pty/, // a recorded image URL; a duration; a name in a prebuilt .wasm
  /VT3\w+|vt3xx/i, // terminal models
  /(?<![\w.])t3tools\/[\w$-]+/, // sample repositories in tests
];

// Sample GitHub repositories in tests, which only have to match each other.
const TEST_SAMPLES =
  /T3Tools(?:\/platform)?(?:[/-]T3Code)?|(?<![\w-])t3code\b|PingDotGG\/T3Code|\bT3$|^t3$/i;

const apply = (text) => {
  const kept = [];
  let out = text.replace(KEEP, (match) => `\u0001${kept.push(match) - 1}\u0002`);
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out.replace(/\u0001(\d+)\u0002/g, (_, index) => kept[Number(index)]);
};

const SELF_TEST = [
  ["mcp__t3-code__t3_thread_read", "mcp__dume__dume_thread_read"],
  ["T3.workflow", "Dume.workflow"],
  [
    "t3/persistence/PullRequestReviewGuides/PullRequestReviewGuideRepository",
    "dume/persistence/PullRequestReviewGuides/PullRequestReviewGuideRepository",
  ],
  ["T3ProjectFile t3Home hasT3Mcp T3CODE_HOME", "DumeProjectFile dumeHome hasDumeMcp DUME_HOME"],
  ["refs/t3/x ~/.t3/x ~/.navcode/x bin/t3.cmd", "refs/dume/x ~/.dume/x ~/.dume/x bin/dume.cmd"],
  ["com.t3tools.T3Code.desktop com.t3tools.t3code", "com.dume.App.desktop com.dume.app"],
  ["T3 Code (Nightly) T3’s", "Dum-E (Nightly) Dum-E’s"],
  [
    "/tmp/.mount_T3-Codold123 /tmp/.mount_T3abc/x",
    "/tmp/.mount_Dum-E-old123 /tmp/.mount_Dum-Eabc/x",
  ],
  ["urn%3At3%3Aparams urn:t3:params", "urn%3Adume%3Aparams urn:dume:params"],
  [
    "raw.githubusercontent.com/prnvtripathi/navcode/main/apps/server/src/provider/model-manifest.json",
    "raw.githubusercontent.com/prnvtripathi/dum-e/main/apps/server/src/provider/model-manifest.json",
  ],
  ...[
    "github.com/pingdotgg/t3code/pull/1",
    "getUint32",
    "uint32_t",
    "attempt3",
    "T3 Tools",
    "aT3bC+/9".repeat(9),
  ].map((text) => [text, text]),
];

const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });

const textOf = (file) => {
  const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const bytes = NodeFS.readFileSync(file);
  return bytes.subarray(0, 8000).includes(0) ? null : bytes.toString("utf8");
};

const mode = process.argv[2];
if (mode === "--self-test") {
  const failed = SELF_TEST.filter(([input, expected]) => apply(input) !== expected);
  for (const [input, expected] of failed)
    console.error(`FAIL ${input}\n  want ${expected}\n  got  ${apply(input)}`);
  console.log(`self-test: ${SELF_TEST.length - failed.length}/${SELF_TEST.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

const files = git("ls-files", "-z")
  .split("\0")
  .filter((file) => file && !SKIP.test(file));

if (mode === "--check") {
  const found = new Map();
  for (const file of files) {
    for (const [where, text] of [
      ["path", file],
      ["text", textOf(file) ?? ""],
    ]) {
      for (const [index, line] of text.replace(KEEP, "").split("\n").entries()) {
        for (const [token] of line.matchAll(/[\w$.@/-]*(?:t3|navcode)[\w$.@/-]*/gi)) {
          let rest = token;
          for (const allowed of ALLOWED)
            rest = rest.replace(new RegExp(allowed, `g${allowed.flags}`), "");
          if (file.includes(".test.")) rest = rest.replace(TEST_SAMPLES, "");
          if (/t3|navcode/i.test(rest))
            found.set(`${file}:${where === "path" ? 0 : index + 1} ${token}`, rest);
        }
      }
    }
  }
  for (const key of found.keys()) console.log(key.slice(0, 200));
  console.log(`check: ${found.size} old names left`);
  process.exit(found.size ? 1 : 0);
}

if (mode !== "--dry-run" && mode !== "--write") {
  console.error("usage: --self-test | --dry-run | --write | --check");
  process.exit(2);
}

const moves = files.map((file) => [file, apply(file)]).filter(([from, to]) => from !== to);
const targets = new Set();
for (const [, to] of moves) {
  if (targets.has(to) || NodeFS.existsSync(to)) throw new Error(`Path conflict: ${to}`);
  targets.add(to);
}
let changedFiles = 0;
let changedLines = 0;
for (const file of files) {
  const before = textOf(file);
  if (before === null) continue;
  const after = apply(before);
  if (after === before) continue;
  changedFiles++;
  const next = after.split("\n");
  changedLines += before.split("\n").filter((line, index) => line !== next[index]).length;
  if (mode === "--write") NodeFS.writeFileSync(file, after);
}
if (mode === "--write")
  for (const [from, to] of moves) {
    NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
    git("mv", from, to);
  }
console.log({ changedFiles, changedLines, moved: moves.length });
