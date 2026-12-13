// Usage: AGENTS.md "Fork releases"; --previous-tag defaults to the fork's latest release.
// Fork highlights come first, then the highlights upstream wrote in its nightlies for the commits
// this release brings in. The desktop update popover reads only what comes before <details>.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

const FORK = "LaMarCab76/t3code";
const UPSTREAM = "pingdotgg/t3code";
const UPSTREAM_MAIN = "upstream/main";
const SHA = /^[0-9a-f]{40}$/;
const SUMMARY_END = /<details>\s*<summary>\s*Full changelog\s*<\/summary>/i;

const { values: args } = NodeUtil.parseArgs({
  options: {
    version: { type: "string" },
    ref: { type: "string" },
    output: { type: "string" },
    "previous-tag": { type: "string" },
    "fork-highlights": { type: "string" },
    appendix: { type: "string" },
  },
});
if (!args.version || !args.ref || !args.output) {
  throw new Error("--version, --ref and --output are required");
}

const run = (command, commandArgs) =>
  NodeChildProcess.execFileSync(command, commandArgs, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  }).trim();
const git = (...gitArgs) => run("git", gitArgs);
const gh = (...ghArgs) => run("gh", ghArgs);
const isAncestor = (commit, descendant) => {
  try {
    NodeChildProcess.execFileSync("git", ["merge-base", "--is-ancestor", commit, descendant], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
};
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const readLines = (path) =>
  path
    ? NodeFS.readFileSync(path, "utf8")
        .split("\n")
        .map((line) => line.trimEnd())
        .filter(Boolean)
    : [];

const previous = JSON.parse(
  gh(
    "release",
    "view",
    ...(args["previous-tag"] ? [args["previous-tag"]] : []),
    "-R",
    FORK,
    "--json",
    "tagName,targetCommitish",
  ),
);
let previousRef = previous.targetCommitish;
if (!SHA.test(previousRef)) {
  git("fetch", "--quiet", "origin", `refs/tags/${previous.tagName}:refs/tags/${previous.tagName}`);
  previousRef = git("rev-parse", `${previous.tagName}^{commit}`);
}
const ref = git("rev-parse", "--verify", `${args.ref}^{commit}`);

git("fetch", "--quiet", "upstream", "main");
const from = git("merge-base", previousRef, UPSTREAM_MAIN);
const to = git("merge-base", ref, UPSTREAM_MAIN);
const fromTime = Date.parse(git("show", "-s", "--format=%cI", from));

// A nightly belongs to the first fork release that contains its target commit. Nightlies cover
// main end to end, so stable releases (which repeat them) are skipped.
const nightlies = [];
if (from !== to) {
  for (let page = 1; page <= 20; page += 1) {
    const releases = JSON.parse(gh("api", `repos/${UPSTREAM}/releases?per_page=100&page=${page}`));
    for (const release of releases) {
      if (release.draft || !release.tag_name.includes("-nightly.")) continue;
      if (!SHA.test(release.target_commitish)) continue;
      if (isAncestor(release.target_commitish, to) && !isAncestor(release.target_commitish, from)) {
        nightlies.push(release);
      }
    }
    const reachedRangeStart = releases.some(
      (release) => Date.parse(release.published_at ?? release.created_at) < fromTime,
    );
    if (releases.length < 100 || reachedRangeStart) break;
  }
}

const bullets = [];
const labels = new Set();
let remaining = 0;
let hasFixes = false;
let hasPerf = false;
const countKind = (kind) => {
  if (/bug fix/i.test(kind)) hasFixes = true;
  if (/performance/i.test(kind)) hasPerf = true;
};
for (const nightly of nightlies) {
  const body = nightly.body ?? "";
  const summaryEnd = body.search(SUMMARY_END);
  if (summaryEnd < 0) {
    // No model summary upstream: only GitHub's generated list, so count its fixes.
    for (const line of body.split("\n")) {
      const kind = /^\* (fix|perf)(?:\([^)]*\))?!?:/i.exec(line)?.[1]?.toLowerCase();
      if (!kind) continue;
      remaining += 1;
      countKind(kind === "perf" ? "performance" : "bug fix");
    }
    continue;
  }
  for (const line of body
    .slice(0, summaryEnd)
    .split("\n")
    .map((text) => text.trim())) {
    const bullet = /^- \*\*(.+?)\*\* \S/.exec(line);
    if (bullet) {
      if (!labels.has(bullet[1])) bullets.push(line);
      labels.add(bullet[1]);
      continue;
    }
    const footer = /^(?:### Plus (\d+) more (.+)\.|\*\*(\d+) (.+)\.\*\*)$/.exec(line);
    if (footer) {
      remaining += Number(footer[1] ?? footer[3]);
      countKind(footer[2] ?? footer[4]);
    }
  }
}

let kind = "bug fixes and performance improvements";
if (!hasPerf) kind = remaining === 1 ? "bug fix" : "bug fixes";
if (!hasFixes) kind = remaining === 1 ? "performance improvement" : "performance improvements";

const highlights = [...readLines(args["fork-highlights"]), ...bullets];
let summary = highlights.join("\n");
if (remaining > 0) {
  summary = highlights.length
    ? `${summary}\n\n### Plus ${remaining} more ${kind}.`
    : `**${remaining} ${kind}.**`;
}

const changes = Number(git("rev-list", "--count", "--no-merges", `${previousRef}..${ref}`));
const contributors = new Set(
  git("log", "--no-merges", "--format=%an", `${previousRef}..${ref}`)
    .split("\n")
    .filter((name) => name && !name.endsWith("[bot]")),
).size;
const header = `**v${args.version.replace(/^v/, "")}** · ${plural(changes, "change")} from ${plural(contributors, "contributor")}`;

const changelog = [
  `**Full Changelog**: https://github.com/${FORK}/compare/${previousRef}...${ref}`,
];
if (nightlies.length > 0) {
  changelog.push(
    `Upstream highlights come from these \`${UPSTREAM}\` nightlies, which list every pull request:`,
    nightlies.map((nightly) => `- [${nightly.name}](${nightly.html_url})`).join("\n"),
  );
  if (nightlies[0].target_commitish !== to) {
    changelog.push(
      `Upstream commits after the newest nightly above, up to \`${to.slice(0, 12)}\`, are highlighted in the next release.`,
    );
  }
}
const details = `<details>\n<summary>Full changelog</summary>\n\n${changelog.join("\n\n")}\n\n</details>`;
const appendix = args.appendix ? NodeFS.readFileSync(args.appendix, "utf8").trim() : "";

NodeFS.writeFileSync(
  args.output,
  `${[header, summary, details, appendix].filter(Boolean).join("\n\n").trimEnd()}\n`,
);
console.log(
  `${args.output}: ${nightlies.length} upstream nightlies, ${bullets.length} upstream highlights, ` +
    `${remaining} more fixes, ${previous.tagName}..${ref.slice(0, 12)}`,
);
