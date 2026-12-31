// Our forks ship as archives (apps/*/deps/*.tgz). An archive is accepted only when the fork's own
// "T3 archive" workflow built and signed it on a push to the fork's T3 branch: then its source was
// merged there first, and nobody's local build ships. See apps/mobile/deps/README.md.
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdtempSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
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

function verify(archive, fork, workflow = "t3-archive.yml") {
  const args = ["attestation", "verify", archive, "--repo", fork.repo].concat(
    ["--signer-workflow", `${fork.repo}/.github/workflows/${workflow}`],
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

// The app downloads audio.cpp instead: runtime.ts pins a release of our fork and the hash of each file.
const AUDIO_CPP = { repo: "pingdotgg/audio.cpp", branch: "t3/portable-builds" };
const AUDIO_CPP_PINS = "packages/audio-cpp/src/runtime.ts";
const audioCppPins = (source) => ({
  version: source.match(/AUDIO_CPP_VERSION = "([\w.-]+)"/)?.[1],
  hashes: source.match(/\b[0-9a-f]{64}\b/g) ?? [],
});

function audioCppProblem() {
  const pins = audioCppPins(readFileSync(AUDIO_CPP_PINS, "utf8"));
  const before = audioCppPins(run("git", ["show", `HEAD^1:${AUDIO_CPP_PINS}`]));
  if (JSON.stringify(pins) === JSON.stringify(before)) return null;
  const { repo } = AUDIO_CPP;
  const release = JSON.parse(run("gh", ["api", `repos/${repo}/releases/tags/${pins.version}`]));
  const directory = mkdtempSync(path.join(tmpdir(), "audio-cpp-"));
  for (const hash of pins.hashes) {
    const asset = release.assets.find((candidate) => candidate.digest === `sha256:${hash}`);
    if (!asset) return `pins ${hash}, which is no file of ${repo}'s release ${pins.version}.`;
    run("gh", ["release", "download", pins.version, "-R", repo, "-p", asset.name, "-D", directory]);
    const file = path.join(directory, asset.name);
    const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (actual !== hash) return `pins ${hash}, but ${asset.name} is ${actual}.`;
    try {
      verify(file, AUDIO_CPP, "t3-signed-release.yml");
    } catch (error) {
      return (
        `pins ${asset.name}, which was not published by ${repo}'s "T3 signed release" workflow. ` +
        `See ci/t3/README.md there.\n${error.message}`
      );
    }
    console.log(`${asset.name}: published by ${repo}@${AUDIO_CPP.branch}`);
  }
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

const checks = archives.map((archive) => [archive, () => problemWith(archive)]);
if (changed.includes(AUDIO_CPP_PINS)) checks.push([AUDIO_CPP_PINS, audioCppProblem]);
let failed = false;
for (const [archive, check] of checks) {
  const problem = check();
  if (problem === null) continue;
  failed = true;
  console.error(`::error file=${archive}::${`${archive} ${problem}`.replaceAll("\n", "%0A")}`);
}
if (failed) process.exit(1);
