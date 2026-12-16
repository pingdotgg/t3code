#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot release command; synchronous Node APIs keep it small.
// Releases Biscuit Code: picks the next version from commit titles, builds the Windows installer,
// tags and pushes, then publishes a GitHub Release that installed copies auto-update from.
// Usage: node scripts/release-fork.ts [--dry-run]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const REPO = "holisticbiscuit/biscuit-code";
// Upstream's own `v*` tags live in this clone too, so the fork's tags need their own prefix.
const TAG_PREFIX = "biscuit-v";
const FIRST_VERSION = "1.0.0";
const VERSIONED_PACKAGES = ["apps/desktop/package.json", "apps/server/package.json"];

export function nextVersion(current: string, titles: ReadonlyArray<string>): string | null {
  const changes = titles.filter((title) => !title.startsWith("chore(release):"));
  if (changes.length === 0) return null;
  const [major = 0, minor = 0, patch = 0] = current.split(".").map(Number);
  return changes.some((title) => /^feat(\(.*\))?!?:/.test(title))
    ? `${major}.${minor + 1}.0`
    : `${major}.${minor}.${patch + 1}`;
}

const root = NodePath.resolve(import.meta.dirname, "..");

function run(command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv): string {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: env ?? process.env,
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status})`);
  }
  return result.stdout.trim();
}

function lastTag(): string | null {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["describe", "--tags", "--abbrev=0", "--match", `${TAG_PREFIX}*`],
    { cwd: root, encoding: "utf8" },
  );
  return result.status === 0 ? result.stdout.trim() : null;
}

function setPackageVersion(file: string, version: string) {
  const path = NodePath.join(root, file);
  const text = NodeFS.readFileSync(path, "utf8");
  NodeFS.writeFileSync(path, text.replace(/"version": "[^"]*"/, `"version": "${version}"`));
}

function main() {
  const dryRun = process.argv.includes("--dry-run");

  const tag = lastTag();
  const titles = tag
    ? run("git", ["log", "--first-parent", `${tag}..HEAD`, "--format=%s"])
        .split("\n")
        .filter(Boolean)
    : [];
  const version = tag ? nextVersion(tag.slice(TAG_PREFIX.length), titles) : FIRST_VERSION;
  if (version === null) {
    console.log(`Nothing new since ${tag}.`);
    return;
  }
  console.log(`Next release: v${version}${tag ? ` (after ${tag}, ${titles.length} commits)` : ""}`);
  if (dryRun) return;

  if (run("git", ["status", "--porcelain"]) !== "") {
    throw new Error("Commit or stash your changes first: the release builds what is committed.");
  }
  // Fail before the long build, not after it.
  run("gh", ["auth", "status"]);
  run("git", ["push", "--dry-run", "origin", "HEAD:main"]);

  for (const file of VERSIONED_PACKAGES) setPackageVersion(file, version);

  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
    T3CODE_DESKTOP_UNTRUSTED_BUNDLE: "true",
    T3CODE_DESKTOP_UPDATE_REPOSITORY: REPO,
  };
  delete buildEnv.GITHUB_REPOSITORY;
  try {
    run(
      process.execPath,
      [
        "scripts/build-desktop-artifact.ts",
        "--platform",
        "win",
        "--target",
        "nsis",
        "--arch",
        "x64",
        "--build-version",
        version,
      ],
      buildEnv,
    );
  } catch (error) {
    run("git", ["checkout", "--", ...VERSIONED_PACKAGES]);
    throw error;
  }

  const installer = `release/Biscuit-Code-${version}-x64.exe`;
  const assets = [installer, `${installer}.blockmap`, "release/latest.yml"];
  for (const asset of assets) {
    if (!NodeFS.existsSync(NodePath.join(root, asset))) {
      run("git", ["checkout", "--", ...VERSIONED_PACKAGES]);
      throw new Error(`The build did not produce ${asset}.`);
    }
  }

  const newTag = `${TAG_PREFIX}${version}`;
  run("git", ["commit", "-m", `chore(release): v${version}`, "--", ...VERSIONED_PACKAGES]);
  run("git", ["tag", newTag]);
  try {
    run("git", ["push", "--atomic", "origin", "HEAD:main", newTag]);
  } catch (error) {
    // Undo locally so a rerun releases this version again instead of finding nothing new.
    run("git", ["tag", "-d", newTag]);
    run("git", ["reset", "--keep", "HEAD~1"]);
    throw error;
  }

  const notes =
    titles.length > 0 ? titles.map((title) => `- ${title}`).join("\n") : "First release.";
  const publish = [
    "release",
    "create",
    newTag,
    "--repo",
    REPO,
    "--title",
    `Biscuit Code v${version}`,
    "--notes",
    notes,
    "--latest",
    ...assets,
  ];
  try {
    run("gh", publish);
  } catch (error) {
    console.error(
      `Pushed ${newTag}, but publishing failed. Retry with:\n  gh ${publish.map((arg) => JSON.stringify(arg)).join(" ")}`,
    );
    throw error;
  }
  console.log(`Published https://github.com/${REPO}/releases/tag/${newTag}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
