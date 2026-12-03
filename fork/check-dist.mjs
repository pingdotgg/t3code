// Fails when a built bundle still carries a T3 host, id or name a person could meet. usage: node fork/check-dist.mjs <dist>...
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const RULES = [
  [
    "host",
    /[a-z0-9.-]*\bt3\.(?:codes|chat|tools)\b|ingest\.t3|api\.axiom\.co|posthog\.com|phc_[A-Za-z0-9]{20}|registry\.npmjs\.org\/t3\b|apps\.apple\.com\/[a-z/]*t3-code/g,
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
];
// Names a bundled dependency prints about itself, and files that must name their authors.
const SKIP = /third-party-licenses\.json$|\.map$/;
// The empty build setting; a dev worktree's own folder; sessions T3 Code ran in its worktrees, left out of imports.
const ALLOWED = [
  /derived from the T3 Code source code/,
  /T3CODE_DESKTOP_UPDATE_REPOSITORY:``/,
  /join\(worktreePath, "\.t3"\)/,
  /includes\("\/\.t3\/worktrees\/"\)/,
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
process.argv.slice(2).forEach(walk);
console.log(found === 0 ? "clean" : `${found} left`);
process.exit(found === 0 ? 0 : 1);
