#!/usr/bin/env node
// Merges an upstream (pingdotgg/t3code) release into the fork with the fork's merge policies applied.
// See README.md next to this file.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";
const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const root = NodePath.resolve(here, "../..");
const CATALOG = /^apps\/(web|mobile|desktop)\/src\/i18n\/translations\/[^/]+\.json$/;
const FORK_FROZEN = [".github/workflows"];

const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 << 20,
  }).trimEnd();
const tryGit = (...args) =>
  NodeChildProcess.spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 << 20 });
const lines = (text) => text.split("\n").filter(Boolean);
const die = (message) => {
  console.error(`upstream-sync: ${message}`);
  process.exit(1);
};

const [command = "help", ...rest] = process.argv.slice(2);
const option = (name) => {
  const index = rest.indexOf(`--${name}`);
  return index === -1 ? undefined : rest[index + 1];
};

function ensureUpstream() {
  if (tryGit("remote", "get-url", "upstream").status !== 0) {
    git("remote", "add", "upstream", UPSTREAM_URL);
    git("remote", "set-url", "--push", "upstream", "no-push");
  }
  git("fetch", "--quiet", "upstream", "main", "--tags");
}

function latestStableTag() {
  const tags = lines(git("tag", "--list", "v*", "--merged", "upstream/main", "--sort=-v:refname"));
  return tags.find((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
}

// Merge drivers and attributes live in the local clone (.git/config, .git/info/attributes),
// so the fork adds nothing to upstream's .gitattributes.
function installPolicies() {
  // Git runs merge drivers from the top of the worktree, so the path stays valid in every worktree.
  const driver = "node tools/upstream-sync/merge-catalog.mjs %O %A %B";
  git("config", "merge.gt-catalog.name", "gt translation catalogs, merged key by key");
  git("config", "merge.gt-catalog.driver", driver);
  git("config", "rerere.enabled", "true");
  git("config", "rerere.autoUpdate", "true");
  const attributes = NodePath.join(git("rev-parse", "--git-common-dir"), "info", "attributes");
  NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(root, attributes)), { recursive: true });
  const path = NodePath.resolve(root, attributes);
  const begin = "# upstream-sync: begin";
  const end = "# upstream-sync: end";
  const block = [
    begin,
    "apps/web/src/i18n/translations/*.json merge=gt-catalog",
    "apps/mobile/src/i18n/translations/*.json merge=gt-catalog",
    "apps/desktop/src/i18n/translations/*.json merge=gt-catalog",
    end,
  ].join("\n");
  const current = NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : "";
  const kept = current.replace(new RegExp(`${begin}[\\s\\S]*?${end}\\n?`), "");
  NodeFS.writeFileSync(path, `${kept}${kept && !kept.endsWith("\n") ? "\n" : ""}${block}\n`);
}

const unmerged = () => lines(git("diff", "--name-only", "--diff-filter=U"));

// The fork runs no GitHub Actions: its workflows stay as they are on the fork, whatever upstream did.
function keepForkFrozen() {
  for (const dir of FORK_FROZEN) {
    const theirsOnly = lines(
      git("diff", "--cached", "--name-only", "--diff-filter=A", "HEAD", "--", dir),
    );
    if (theirsOnly.length > 0) git("rm", "-q", "-f", "--", ...theirsOnly);
    const conflicted = unmerged().filter((file) => file.startsWith(`${dir}/`));
    for (const file of conflicted) {
      if (tryGit("cat-file", "-e", `HEAD:${file}`).status === 0)
        git("checkout", "HEAD", "--", file);
      else git("rm", "-q", "-f", "--", file);
    }
    if (tryGit("cat-file", "-e", `HEAD:${dir}`).status === 0) git("checkout", "HEAD", "--", dir);
  }
}

// Catalogs git could not hand to the driver (modify/delete, or a clone without the driver).
function mergeLeftoverCatalogs() {
  const resolved = [];
  for (const file of unmerged().filter((name) => CATALOG.test(name))) {
    const stage = (n) => {
      const result = tryGit("show", `:${n}:${file}`);
      return result.status === 0 ? result.stdout : "{}";
    };
    const tmp = NodePath.join(git("rev-parse", "--git-dir"), "upstream-sync");
    NodeFS.mkdirSync(NodePath.resolve(root, tmp), { recursive: true });
    const [base, ours, theirs] = ["base", "ours", "theirs"].map((name) =>
      NodePath.resolve(root, tmp, name),
    );
    NodeFS.writeFileSync(base, stage(1));
    NodeFS.writeFileSync(ours, stage(2));
    NodeFS.writeFileSync(theirs, stage(3));
    const run = NodeChildProcess.spawnSync(
      "node",
      [NodePath.join(here, "merge-catalog.mjs"), base, ours, theirs],
      {
        stdio: "inherit",
      },
    );
    if (run.status !== 0) continue;
    NodeFS.writeFileSync(NodePath.resolve(root, file), NodeFS.readFileSync(ours));
    git("add", "--", file);
    resolved.push(file);
  }
  return resolved;
}

function formatCatalogs() {
  const vp = NodePath.join(root, "node_modules/.bin/vp");
  if (!NodeFS.existsSync(vp))
    return console.warn("upstream-sync: no node_modules yet; run `vp fmt` on the catalogs later");
  const dirs = ["web", "mobile", "desktop"].map((app) => `apps/${app}/src/i18n/translations`);
  NodeChildProcess.spawnSync(vp, ["fmt", ...dirs], { cwd: root, stdio: "ignore" });
  const changed = lines(git("diff", "--name-only", "--", ...dirs)).filter(
    (file) => !unmerged().includes(file),
  );
  if (changed.length > 0) git("add", "--", ...changed);
}

function report() {
  const files = unmerged();
  const base = git("merge-base", "HEAD", "MERGE_HEAD");
  console.log(`\n${files.length} files still need a person (or an agent):`);
  for (const file of files) {
    const text = NodeFS.existsSync(NodePath.resolve(root, file))
      ? NodeFS.readFileSync(NodePath.resolve(root, file), "utf8")
      : "";
    const hunks = (text.match(/^<<<<<<< /gm) ?? []).length;
    const fork = lines(
      git("log", "--format=%h %s", `${base}..HEAD`, "--no-merges", "--", file),
    ).length;
    console.log(
      `  ${file}  (${hunks || "modify/delete"} ${hunks ? "hunks" : ""}, ${fork} fork commits)`,
    );
  }
  if (files.length > 0) console.log("\nThen: node tools/upstream-sync/sync.mjs finish");
}

function start() {
  if (lines(git("status", "--porcelain", "--untracked-files=no")).length > 0)
    die("the working tree is not clean");
  if (NodeFS.existsSync(NodePath.resolve(root, git("rev-parse", "--git-dir"), "MERGE_HEAD")))
    die("a merge is already in progress");
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  if (branch === "main" || branch === "HEAD")
    die("run it on a sync branch, not on main or a detached HEAD");
  ensureUpstream();
  const tag = option("tag") ?? latestStableTag();
  if (!tag) die("no upstream release tag found");
  if (tryGit("merge-base", "--is-ancestor", tag, "HEAD").status === 0) {
    console.log(`upstream-sync: ${tag} is already merged; nothing to do`);
    return;
  }
  installPolicies();
  console.log(`upstream-sync: merging ${tag} into ${branch}`);
  tryGit(
    "-c",
    "merge.conflictStyle=zdiff3",
    "merge",
    "--no-ff",
    "--no-commit",
    "-m",
    `Merge upstream ${tag} into the fork`,
    tag,
  );
  keepForkFrozen();
  const catalogs = mergeLeftoverCatalogs();
  formatCatalogs();
  NodeFS.writeFileSync(
    NodePath.resolve(root, "tools/server-runtime/UPSTREAM_VERSION"),
    `${tag.replace(/^v/, "")}\n`,
  );
  git("add", "tools/server-runtime/UPSTREAM_VERSION");
  if (catalogs.length > 0)
    console.log(`upstream-sync: merged ${catalogs.length} leftover catalogs key by key`);
  report();
  if (unmerged().length === 0)
    console.log("\nNo conflicts left. Next: node tools/upstream-sync/sync.mjs finish");
}

// After the conflicts are resolved: regenerate the catalogs from source and re-check them.
function finish() {
  if (unmerged().length > 0) {
    report();
    die("resolve the files above first");
  }
  const vp = NodePath.join(root, "node_modules/.bin/vp");
  if (!NodeFS.existsSync(vp)) die("install dependencies first (vp i)");
  for (const app of ["web", "mobile", "desktop"]) {
    const run = NodeChildProcess.spawnSync(vp, ["run", "i18n:generate"], {
      cwd: NodePath.join(root, "apps", app),
      stdio: "inherit",
    });
    if (run.status !== 0) die(`i18n:generate failed in apps/${app}`);
  }
  formatCatalogs();
  console.log(
    "\nCatalogs regenerated. Now: vp run check:changed, the tests of what the merge touched, then commit.",
  );
}

// Upstream files the fork changes, biggest first: what each sync can conflict on.
function footprint() {
  ensureUpstream();
  const base = git("merge-base", "HEAD", option("against") ?? "upstream/main");
  // Modified files only: files the fork adds are its own and never conflict.
  const rows = lines(git("diff", "--numstat", "--diff-filter=M", base, "HEAD"))
    .map((line) => line.split("\t"))
    .filter(
      ([, , file]) => !CATALOG.test(file) && !FORK_FROZEN.some((dir) => file.startsWith(`${dir}/`)),
    )
    .map(([added, removed, file]) => ({ file, changed: Number(added) + Number(removed) }))
    .sort((a, b) => b.changed - a.changed);
  const limit = Number(option("top") ?? 40);
  console.log(
    `${rows.length} upstream files carry fork changes (${rows.reduce((sum, row) => sum + row.changed, 0)} lines).`,
  );
  console.log("Catalogs and .github/workflows are left out: the sync merges those on its own.\n");
  for (const row of rows.slice(0, limit))
    console.log(`${String(row.changed).padStart(6)}  ${row.file}`);
}

const commands = { start, finish, footprint };
if (!commands[command]) {
  console.log(
    `usage: node ${NodePath.relative(process.cwd(), NodePath.join(here, "sync.mjs"))} <start [--tag vX.Y.Z] | finish | footprint [--top N]>`,
  );
  process.exit(command === "help" ? 0 : 1);
}
commands[command]();
