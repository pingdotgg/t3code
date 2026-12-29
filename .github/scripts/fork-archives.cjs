// Our forks ship as archives (apps/*/deps/*.tgz). An archive is accepted only when the fork's own
// "T3 archive" workflow built and signed it on a push to the fork's T3 branch: then its source was
// merged there first, and nobody's local build ships. See apps/mobile/deps/README.md.
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const FORKS = {
  "react-native-screens": { repo: "pingdotgg/react-native-screens", branch: "t3/main" },
  "react-native-enriched-markdown": {
    repo: "pingdotgg/enriched-markdown",
    branch: "t3/mobile-tarball-compact",
  },
  "@pierre/words": { repo: "pingdotgg/pierre", branch: "fork/t3-words" },
};

const run = (command, args) =>
  execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
const readJson = (archive, file) => JSON.parse(run("tar", ["-xzOf", archive, `package/${file}`]));

function verify(archive, fork) {
  const args = ["attestation", "verify", archive, "--repo", fork.repo].concat(
    ["--signer-workflow", `${fork.repo}/.github/workflows/t3-archive.yml`],
    ["--source-ref", `refs/heads/${fork.branch}`],
    ["--deny-self-hosted-runners", "--format", "json"],
  );
  for (let attempt = 1; ; attempt += 1) {
    try {
      return JSON.parse(run("gh", args));
    } catch (error) {
      const why = String(error.stderr || error.message).trim();
      // GitHub answers 404 when nobody signed this file. Anything else may be a passing outage.
      if (attempt === 3 || /HTTP 404|no attestations/i.test(why))
        throw new Error(why, { cause: error });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 5000);
    }
  }
}

function problemWith(archive) {
  const fork =
    /^apps\/[^/]+\/deps\/[^/]+\.tgz$/.test(archive) &&
    FORKS[readJson(archive, "package.json").name];
  if (!fork) return "is not an archive of a fork listed in .github/scripts/fork-archives.cjs.";
  const record = readJson(archive, "t3-fork.json");
  const commit = record.commit ?? record.source;
  const branch = `${fork.repo}@${fork.branch}`;
  let signed;
  try {
    signed = verify(archive, fork);
  } catch (error) {
    return (
      `was not built by ${branch} (its source is ${commit}). Merge that commit into ${fork.branch} ` +
      `through a pull request on https://github.com/${fork.repo}, with a merge commit, then use the ` +
      `archive from the t3-build-* release its CI publishes.\n${error.message}`
    );
  }
  const built = signed.map(
    (entry) => entry.verificationResult.signature.certificate.sourceRepositoryDigest,
  );
  if (!built.includes(commit)) {
    return `says its source is ${commit}, but ${branch} built it from ${built.join(", ")}.`;
  }
  if (!path.basename(archive).endsWith(`-${commit.slice(0, 8)}.tgz`)) {
    return `must keep the name CI gave it, which ends in -${commit.slice(0, 8)}.tgz.`;
  }
  console.log(`${archive}: built from ${commit} on ${branch}`);
  return null;
}

// Only archives the change touches are verified, so an outage at GitHub stops no other change.
const changed = run("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"])
  .split("\0")
  .filter(Boolean);
const all = run("git", [
  "ls-files",
  "-z",
  "--",
  "apps/*/deps/*",
  "*.tgz",
  "*.tar.gz",
  "*.tar",
  ":!apps/*/deps/README.md",
  ":!.repos",
])
  .split("\0")
  .filter(Boolean);
const archives = all.filter((archive) => changed.includes(archive));
if (archives.length === 0) console.log("No fork archive changed.");

let failed = false;
for (const archive of archives) {
  const problem = problemWith(archive);
  if (problem === null) continue;
  failed = true;
  console.error(`::error file=${archive}::${`${archive} ${problem}`.replaceAll("\n", "%0A")}`);
}
if (failed) process.exit(1);
