// Fails when a built bundle still carries a T3 host, id or name a person could meet, or a server's build doesn't start
// and stay up (fork/check-start.mjs). usage: node fork/check-dist.mjs <dist>...
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { startsAndStaysUp } from "./check-start.mjs";

const RULES = [
  [
    "host",
    /[a-z0-9.-]*\bt3\.(?:codes|chat|tools)\b|ingest\.t3|api\.axiom\.co|posthog\.com|phc_[A-Za-z0-9]{20}|registry\.npmjs\.org\/t3\b|apps\.apple\.com\/[a-z/]*t3-code/g,
  ],
  // Where analytics, crash and tracing SDKs send what they collect: a sync must not bring one in.
  [
    "host",
    /\bingest\.(?:[a-z]+\.)?sentry\.io|\bapi(?:-js)?\.mixpanel\.com|\bapi2?\.amplitude\.com|\b(?:api|cdn)\.segment\.(?:io|com)|\b(?:notify|sessions)\.bugsnag\.com|browser-intake-datadoghq\.|google-analytics\.com|googletagmanager\.com/g,
  ],
  ["repository", /pingdotgg/g],
  // Names the fork doesn't own, where code or a person would fetch what is behind them.
  ["stranger", /\binvincible\/app\b|\bnpx (?:-y )?(?:t3|invapp)\b|github\.com\/invincible\b/g],
  ["id", /com\.t3tools\.[A-Za-z0-9.]+/g],
  [
    "name",
    /\bT3(?: |%20)(?:Code|Connect|Chat)\b|\bT3(?:'s| (?:thread|home|server|tool|turn|MCP)s?)\b/g,
  ],
  ["environment", /\bT3CODE_[A-Z_]+/g],
  ["scheme", /(?<![\w-])t3code(?:-dev)?:\/\//g],
  ["home", /["'`/]\.t3["'`/]|\$HOME\/\.t3\b/g],
  ["key", /\bpk_(?:live|test)_[A-Za-z0-9]{10,}/g],
  // T3's wordmark, drawn as upstream's T3Wordmark draws it; a build draws the I-beam in its place (fork/web/).
  ["mark", /M33\.4509 93V47\.56H15\.5309/g],
];
// Names a bundled dependency prints about itself, and files that must name their authors.
const SKIP = /third-party-licenses\.json$|\.map$/;
// Each as the source spells it and as the server's minified bundle does (upstream builds it with `minify: true`).
const ALLOWED = [
  /derived from the T3 Code source code/,
  // The empty build setting.
  /T3CODE_DESKTOP_UPDATE_REPOSITORY:``/,
  // A linked git worktree's own dev home (packages/shared/src/devHome.ts): the worktree just found, joined with `.t3`.
  /join\(worktreePath, "\.t3"\)/,
  /([\w$]+)!==void 0\)return\(yield\*[\w$]+\)\.join\(\1,`\.t3`\)/,
  // Sessions T3 Code ran in its worktrees, left out of imports as the fork's own are (AgentSessionScanner.ts).
  /includes\(["`]\/\.t3\/worktrees\/["`]\)/,
];
let found = 0;
function walk(target) {
  if (NodeFS.statSync(target).isDirectory())
    return NodeFS.readdirSync(target).forEach(
      (name) => name !== "node_modules" && walk(NodePath.join(target, name)),
    );
  if (SKIP.test(target) || !/\.(?:[cm]?js|html|css|json|webmanifest)$/.test(target)) return;
  const text = NodeFS.readFileSync(target, "utf8");
  for (const [kind, pattern] of RULES)
    for (const match of text.matchAll(pattern)) {
      const around = text.slice(Math.max(0, match.index - 40), match.index + match[0].length + 40);
      if (ALLOWED.some((allowed) => allowed.test(around))) continue;
      found++;
      const at = match.index;
      console.log(
        `${kind}\t${target}\t${JSON.stringify(text.slice(Math.max(0, at - 40), at + match[0].length + 40))}`,
      );
    }
}
const OWN_LOOPBACK = "--own-loopback";
const dists = process.argv.slice(2).filter((arg) => arg !== OWN_LOOPBACK);
dists.forEach(walk);
console.log(found === 0 ? "clean" : `${found} left`);
// Where loopback is walled off (Ultra's build user), the start check runs in a bwrap network of its own, server and probe
// both, as tests.sh runs its loopback suites. No bwrap, no pass.
const NET = [
  "--unshare-net",
  "--unshare-user",
  "--die-with-parent",
  "--bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
];
const inOwnNetwork = (dist) => {
  const run = NodeChildProcess.spawnSync(
    "bwrap",
    [...NET, "--", process.execPath, NodePath.join(import.meta.dirname, "check-start.mjs"), dist],
    { encoding: "utf8" },
  );
  if (run.error !== undefined || run.status === null)
    return { ok: false, said: "bwrap can't make a network of its own here" };
  const said = run.stdout.trim().split("\n").at(-1) ?? "";
  return { ok: run.status === 0, said: said.replace(/^doesn't stay up: /, "") };
};
// A server's build must also start: some breaks show only in a build (fork/check-start.mjs).
let starts = true;
for (const dist of dists.filter((dir) => NodeFS.existsSync(NodePath.join(dir, "bin.mjs")))) {
  const { ok, said } = process.argv.includes(OWN_LOOPBACK)
    ? inOwnNetwork(dist)
    : await startsAndStaysUp(dist);
  console.log(ok ? `${dist}: starts` : `${dist}: doesn't stay up: ${said}`);
  starts &&= ok;
}
process.exit(found === 0 && starts ? 0 : 1);
