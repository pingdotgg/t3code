// Merges main into release/mobile-X.Y.Z so the merge base records which commits are handled.
// Native-fingerprint and app-version commits are merged with the branch's own tree so they
// count as handled while their changes stay out.
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { CONFIG_PATH, VERSION_LINE } = require("./set-mobile-version.cjs");

const SHA = /^[0-9a-f]{40}$/;
const PLATFORMS = ["ios", "android"];
const LOCKFILE = "pnpm-lock.yaml";
// Files in other apps cannot affect the store build; package.json stays out so the lockfile still matches.
const NOT_SHIPPED = /^apps\/(?!mobile\/)(?!.*\/package\.json$)/;
// mobile-release-ota.yml tells its own commits from pushed fixes by this email.
const BOT = {
  name: "github-actions[bot]",
  email: "41898282+github-actions[bot]@users.noreply.github.com",
};
// Files that affect node_modules, whose contents and paths Expo hashes.
const INSTALL_INPUTS = [
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".npmrc",
  ".pnpmfile.cjs",
  "patches",
  "apps/mobile/deps",
  ":(glob)**/package.json",
];

function createGit(cwd) {
  const git = (args, options = {}) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
      ...options,
    }).trim();

  const treeOf = (commit) => git(["rev-parse", `${commit}^{tree}`]);

  /** Fixed identity and a date from history so replay produces the same SHA. */
  const commitTree = (tree, parents, date, message) =>
    git(["commit-tree", tree, ...parents.flatMap((sha) => ["-p", sha]), "-m", message], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: BOT.name,
        GIT_AUTHOR_EMAIL: BOT.email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: BOT.name,
        GIT_COMMITTER_EMAIL: BOT.email,
        GIT_COMMITTER_DATE: date,
      },
    });

  const pipe = (input, args, options) =>
    git(args, { input, stdio: ["pipe", "pipe", "inherit"], ...options });

  /** git merge-tree and merge-file exit 1..127 on conflicts and >=128 on errors. */
  const tryMerge = (args) => {
    try {
      return { output: git(args), clean: true };
    } catch (error) {
      if (!(error.status > 0 && error.status < 128)) throw error;
      return { output: error.stdout.trim(), clean: false };
    }
  };

  /**
   * Left-out commits can edit Nitro patches, causing later edits to conflict in pnpm-lock.yaml.
   * The store app does not use Nitro packages, so those patches and hashes follow main.
   */
  const mergeLockfile = (tip, sha) => {
    const lockfiles = [tip, git(["merge-base", tip, sha]), sha].map((commit) => {
      const text = `${git(["show", `${commit}:${LOCKFILE}`])}\n`;
      const hashes = [...text.matchAll(/^ {2}(nitro-ui-\S+): ([0-9a-f]{64})$/gm)];
      return { text, hashes: new Map(hashes.map(([, patch, hash]) => [patch, hash])) };
    });
    const main = lockfiles[2].hashes;
    const directory = mkdtempSync(join(tmpdir(), "mobile-release-lockfile-"));
    try {
      const files = lockfiles.map(({ text, hashes }, index) => {
        let followed = text;
        for (const [patch, hash] of hashes) {
          followed = followed.replaceAll(hash, main.get(patch) ?? hash);
        }
        const file = join(directory, String(index));
        writeFileSync(file, followed);
        return file;
      });
      const { output, clean } = tryMerge(["merge-file", "-p", ...files]);
      if (!clean) return null;
      const patches = [...lockfiles[0].hashes]
        .filter(([patch, hash]) => main.has(patch) && main.get(patch) !== hash)
        .map(([patch]) => `patches/${patch}.patch`);
      return { blob: pipe(`${output}\n`, ["hash-object", "-w", "--stdin"]), patches };
    } finally {
      rmSync(directory, { recursive: true });
    }
  };

  return {
    git,
    treeOf,
    /** Takes main's version for conflicts outside the store app, or returns all conflicts to stop. */
    merge(tip, sha) {
      const options = ["--write-tree", "--name-only", "--no-messages"];
      const { output, clean } = tryMerge(["merge-tree", ...options, tip, sha]);
      if (clean) return { tree: output };
      const [tree, ...names] = output.split("\n");
      const conflicts = [...new Set(names)];
      const lockfile = conflicts.includes(LOCKFILE) ? mergeLockfile(tip, sha) : null;
      const mains = conflicts.filter((path) => NOT_SHIPPED.test(path));
      if (lockfile) mains.push(...lockfile.patches);
      const settled = (path) => mains.includes(path) || (path === LOCKFILE && lockfile);
      if (!conflicts.every(settled)) return { conflicts };

      const entries = mains.map((path) => `0 ${"0".repeat(40)}\t${path}`);
      if (mains.length > 0) entries.push(git(["ls-tree", "-r", sha, "--", ...mains]));
      if (lockfile) entries.push(`100644 blob ${lockfile.blob}\t${LOCKFILE}`);
      const index = join(git(["rev-parse", "--absolute-git-dir"]), "mobile-release-sync.index");
      const env = { ...process.env, GIT_INDEX_FILE: index };
      git(["read-tree", tree], { env });
      pipe(`${entries.filter(Boolean).join("\n")}\n`, ["update-index", "--index-info"], { env });
      // The push job runs in a blobless clone, so main's blobs may not be fetched.
      return { tree: git(["write-tree", "--missing-ok"], { env }) };
    },
    commit(tip, sha, tree, skipped) {
      const [date, subject] = git(["log", "-1", "--format=%cI%n%s", sha]).split("\n");
      const message = skipped ? `Leave out ${subject}` : `Merge main through ${subject}`;
      return commitTree(tree, [tip, sha], date, message);
    },
    /** Without this, a tip with nothing to merge would be published again every hour. */
    markPublished(tip) {
      const [author, date, subject] = git(["log", "-1", "--format=%ae%n%cI%n%s", tip]).split("\n");
      if (author === BOT.email) return tip;
      return commitTree(treeOf(tip), [tip], date, `Publish OTA: ${subject}`);
    },
  };
}

/**
 * `fingerprint(commit)` identifies the store build a commit's JavaScript can run in.
 * `stopped` names the commit that needs a fix; every step before it is good to ship.
 */
function plan({ repo, branch, main, fingerprint }) {
  const base = repo.git(["rev-parse", branch]);
  const commits = repo
    .git(["rev-list", "--reverse", "--first-parent", main, `^${base}`])
    .split("\n")
    .filter(Boolean);
  const expected = fingerprint(base);

  const steps = [];
  let tip = base;
  let stopped = null;

  const probe = (sha) => {
    const { tree, conflicts } = repo.merge(tip, sha);
    if (conflicts) return { ok: false, conflicts };
    const merged = repo.commit(tip, sha, tree, false);
    return { ok: fingerprint(merged) === expected, merged };
  };

  let next = 0;
  while (next < commits.length) {
    let last = commits.length - 1;
    let result = probe(commits[last]);
    // Binary search for the first commit that conflicts or changes the fingerprint.
    let good = next - 1;
    let accepted = null;
    if (!result.ok) {
      while (last - good > 1) {
        const middle = Math.floor((good + last) / 2);
        const attempt = probe(commits[middle]);
        if (attempt.ok) {
          good = middle;
          accepted = attempt;
        } else {
          last = middle;
        }
      }
      if (accepted) {
        steps.push({ sha: commits[good], action: "merge" });
        tip = accepted.merged;
      }
      result = probe(commits[last]);
    }

    const sha = commits[last];
    if (result.ok) {
      steps.push({ sha, action: "merge" });
      tip = result.merged;
    } else if (!result.conflicts || fingerprint(sha) !== fingerprint(`${sha}^`)) {
      steps.push({ sha, action: "skip" });
      tip = repo.commit(tip, sha, repo.treeOf(tip), true);
    } else {
      stopped = { sha, conflicts: result.conflicts };
      break;
    }
    next = last + 1;
  }
  return { base, tip: repo.markPublished(tip), steps, stopped };
}

/** Treats the plan as untrusted: it can only choose which main commits to merge or leave out. */
function replay({ repo, main, plan: { base, tip: expected, steps } }) {
  if (![base, expected].every((sha) => SHA.test(sha)))
    throw new Error("The plan names a bad commit.");
  let tip = base;
  for (const { sha, action } of steps) {
    if (!SHA.test(sha) || !["merge", "skip"].includes(action)) {
      throw new Error("The plan has a bad step.");
    }
    repo.git(["merge-base", "--is-ancestor", sha, main]);
    if (action === "skip") {
      // Ensure earlier commits are already on tip so this skip cannot silently drop them.
      repo.git(["merge-base", "--is-ancestor", `${sha}^`, tip]);
      tip = repo.commit(tip, sha, repo.treeOf(tip), true);
      continue;
    }
    const { tree, conflicts } = repo.merge(tip, sha);
    if (conflicts) throw new Error(`${sha} does not merge cleanly.`);
    tip = repo.commit(tip, sha, tree, false);
  }
  tip = repo.markPublished(tip);
  if (tip !== expected) throw new Error(`Replaying the plan made ${tip}, not ${expected}.`);
  return tip;
}

function createFingerprint(repo) {
  const run = (command, args) =>
    execFileSync(command, args, {
      cwd: "apps/mobile",
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    });
  let installed = null;
  return (commit) => {
    repo.git(["checkout", "--quiet", "--detach", commit]);
    const changed =
      installed === null ||
      repo.git(["diff", "--name-only", installed, commit, "--", ...INSTALL_INPUTS]) !== "";
    if (changed) {
      run("pnpm", [
        "install",
        "--frozen-lockfile",
        "--prefer-offline",
        "--filter=@t3tools/mobile...",
      ]);
    }
    installed = commit;
    const hashes = PLATFORMS.map(
      (platform) =>
        JSON.parse(run("npx", ["expo-updates", "fingerprint:generate", "--platform", platform]))
          .hash,
    );
    // Expo leaves the version out. Without it, 2.6.3 would report itself as 2.6.4 once main does.
    const version = VERSION_LINE.exec(repo.git(["show", `${commit}:${CONFIG_PATH}`]))?.[2];
    if (!version) throw new Error(`Could not read the app version at ${commit}.`);
    return [version, ...hashes].join(" ");
  };
}

// `plan <branch> <main> <plan.json>` checks out candidates to fingerprint them.
// `replay <plan.json> <main>` repeats the plan with plain git and prints the tip.
if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  const repo = createGit(process.cwd());
  if (command === "plan") {
    const [branch, main, output] = args;
    const result = plan({ repo, branch, main, fingerprint: createFingerprint(repo) });
    repo.git(["checkout", "--quiet", "--detach", result.tip]);
    writeFileSync(output, JSON.stringify(result, null, 2));
  } else if (command === "replay") {
    const [input, main] = args;
    console.log(replay({ repo, main, plan: JSON.parse(readFileSync(input, "utf8")) }));
  } else {
    throw new Error(`Unknown command '${command}'.`);
  }
}

module.exports = { createGit, plan, replay };
