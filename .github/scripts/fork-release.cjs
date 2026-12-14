#!/usr/bin/env node
// Steps shared by the fork's release workflows, release-fork.yml,
// release-fork-macos.yml and release-fork-retry.yml. Plain CommonJS: their jobs
// run it without installing.
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const PUBLIC_CONFIG = [
  ["clerk_publishable_key", "T3CODE_CLERK_PUBLISHABLE_KEY"],
  ["clerk_jwt_template", "T3CODE_CLERK_JWT_TEMPLATE"],
  ["clerk_cli_oauth_client_id", "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID"],
  ["relay_url", "T3CODE_RELAY_URL"],
];
const SAFE_CONFIG_VALUE = /^[A-Za-z0-9._:/-]+$/;
const SAFE_TAG = /^[A-Za-z0-9._-]+$/;
const CARRIED_PREFIX = "../";
const FEED_FILE_LINE = /^(\s*(?:-\s+)?(?:url|path):\s*)(['"]?)([^'"\s]+)\2[ \t]*$/gm;
const FULL_SHA = /^[0-9a-f]{40}$/;
// The macOS build of the latest release: the first build, reruns and replacement dispatches
// share these attempts. A failing run replaces itself up to MACOS_IMMEDIATE_ATTEMPTS, or up
// to MACOS_MAX_ATTEMPTS when GitHub gave its failed jobs no runner; the schedule does the rest.
const MACOS_IMMEDIATE_ATTEMPTS = 3;
const MACOS_MAX_ATTEMPTS = 24;
const MACOS_WORKFLOW = "release-fork-macos.yml";
const LEGACY_MACOS_ARM64_RUNNERS = ["macos-26", "macos-15"];
const MACOS_ARM64_RUNNERS = ["macos-26", "macos-15", "xcode-27"];
const MACOS_INTEL_RUNNERS = ["macos-26-intel", "macos-15-intel"];
const MACOS_SIGN_RUNNERS = [...MACOS_INTEL_RUNNERS, ...MACOS_ARM64_RUNNERS];
const MACOS_RUNNERS = [...MACOS_ARM64_RUNNERS, ...MACOS_INTEL_RUNNERS];
const SIGN_JOB_NAME = "Desktop macOS arm64 / Sign macOS arm64";
const MACOS_ALERT_THRESHOLD = 3;
const RELEASE_TAG = /^v[0-9]+\.[0-9]+\.[0-9]+$/;
const macosTitle = (tag) => `Release (fork) macOS ${tag}`;
const MACOS_STAGES = {
  "Desktop macOS arm64 / Sign macOS arm64": {
    startStage: "sign",
    uploadStep: "Upload staged build output",
    preflightUploadStep: "Upload staged macOS build",
    artifacts: ["desktop-stage-mac-arm64"],
  },
  "Desktop macOS arm64 / Verify": {
    startStage: "verify",
    uploadStep: "Upload build artifacts",
    preflightUploadStep: "Upload signed macOS build",
    artifacts: ["desktop-mac-arm64"],
  },
};
const MACOS_STAGE_ARTIFACTS = Object.fromEntries(
  Object.entries(MACOS_STAGES).map(([jobName, { artifacts }]) => [jobName, artifacts]),
);

/**
 * The public T3 Connect identifiers that development builds read, as
 * `output=value` lines for GITHUB_OUTPUT. A missing one is empty: the build
 * then has no T3 Connect.
 */
function publicConfig(envExample) {
  return PUBLIC_CONFIG.map(([output, name]) => {
    const line = envExample.split("\n").find((entry) => entry.startsWith(`${name}=`));
    const value = line === undefined ? "" : line.slice(name.length + 1).trim();
    if (value !== "" && !SAFE_CONFIG_VALUE.test(value)) {
      throw new Error(`${name} is malformed in .env.example.`);
    }
    return `${output}=${value}`;
  });
}

/**
 * Rewrites a release's latest-mac.yml so another release can serve it.
 * electron-updater's GitHub provider resolves each file against
 * `releases/download/<the latest tag>/`, so `../<tag>/<file>` reaches the
 * release that holds the file. A feed carried before already points there.
 */
function carryMacosFeed(feed, tag) {
  if (!SAFE_TAG.test(tag)) {
    throw new Error(`Release tag '${tag}' is not a plain tag name.`);
  }
  let files = 0;
  const carried = feed.replace(FEED_FILE_LINE, (line, key, quote, file) => {
    files += 1;
    return file.startsWith(CARRIED_PREFIX)
      ? line
      : `${key}${quote}${CARRIED_PREFIX}${tag}/${file}${quote}`;
  });
  if (files === 0) {
    throw new Error(`The latest-mac.yml of ${tag} names no files.`);
  }
  return carried;
}

function githubApi(endpoint) {
  return JSON.parse(
    execFileSync("gh", ["api", endpoint], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
}

function listPages(api, path, field) {
  const result = [];
  for (let page = 1; ; page++) {
    const batch = api(`${path}&per_page=100&page=${page}`);
    const members = batch[field];
    result.push(...members);
    if (result.length >= batch.total_count) return result;
    if (members.length === 0) throw new Error(`Incomplete GitHub ${field} listing.`);
  }
}

function availableArtifact(repo, runId, name, api, now) {
  const artifacts = listPages(
    api,
    `${repo}/actions/runs/${runId}/artifacts?name=${name}`,
    "artifacts",
  );
  return (
    artifacts.filter(
      (a) => a.name === name && a.expired === false && Date.parse(a.expires_at) > now,
    ).length === 1
  );
}

function macosPublisherRun(tag, sha, { repository, defaultBranch, api = githubApi }) {
  if (!repository || !defaultBranch || !SAFE_TAG.test(tag) || !FULL_SHA.test(sha)) {
    throw new Error(
      "A repository, default branch, plain release tag and full release SHA are required.",
    );
  }
  const repo = `repos/${repository}`;
  const release = api(`${repo}/releases/tags/${tag}`);
  if (release.draft || release.tag_name !== tag || release.target_commitish !== sha) {
    throw new Error(`The published release ${tag} does not target ${sha}.`);
  }
  const publishedAt = Date.parse(release.published_at);
  if (!Number.isFinite(publishedAt)) throw new Error(`Release ${tag} has no publication time.`);

  function isReleaseRun(run) {
    return (
      run.repository?.full_name === repository &&
      run.head_repository?.full_name === repository &&
      run.path === ".github/workflows/release-fork.yml" &&
      run.head_branch === defaultBranch &&
      run.head_sha === sha &&
      (run.event === "push" || run.event === "workflow_dispatch")
    );
  }

  const lastLine = (release.body ?? "").trimEnd().split(/\r?\n/).at(-1);
  let runId;
  if (lastLine.startsWith("<!-- codeship-publisher-run:")) {
    const marker = /^<!-- codeship-publisher-run: ([1-9]\d*) -->$/.exec(lastLine);
    if (!marker) throw new Error(`Release ${tag} has an invalid publisher marker.`);
    const run = api(`${repo}/actions/runs/${marker[1]}`);
    if (!isReleaseRun(run) || String(run.id) !== marker[1]) {
      throw new Error(
        `Marked publisher ${marker[1]} is not the release workflow on ${defaultBranch} at ${sha}.`,
      );
    }
    runId = run.id;
  } else {
    // A distinct release of the same SHA can have its own bundle and version.
    const runs = listPages(
      api,
      `${repo}/actions/workflows/release-fork.yml/runs?branch=${encodeURIComponent(defaultBranch)}&head_sha=${sha}`,
      "workflow_runs",
    );
    const publishers = runs.filter(
      (run) =>
        isReleaseRun(run) &&
        listPages(api, `${repo}/actions/runs/${run.id}/jobs?filter=all`, "jobs").some(
          (job) =>
            job.name === "Publish GitHub Release" &&
            job.steps?.some(
              (step) =>
                step.name === "Publish release" &&
                step.conclusion === "success" &&
                Date.parse(step.started_at) <= publishedAt &&
                publishedAt <= Date.parse(step.completed_at),
            ),
        ),
    );
    if (publishers.length !== 1) {
      throw new Error(
        `Found ${publishers.length} publisher runs for ${tag} at ${release.published_at}; expected exactly one.`,
      );
    }
    runId = publishers[0].id;
  }

  return runId;
}

function macosBundleRun(tag, sha, options) {
  const publisher = macosPublisherRun(tag, sha, options);
  const repo = `repos/${options.repository}`;
  if (
    !availableArtifact(
      repo,
      publisher,
      "js-bundle",
      options.api ?? githubApi,
      options.now ?? Date.now(),
    )
  ) {
    throw new Error(
      `Publisher ${publisher} for ${tag} has no unique available js-bundle artifact.`,
    );
  }
  return publisher;
}

function readPreflightLog(repository, job) {
  try {
    return execFileSync(
      "gh",
      [
        "run",
        "view",
        "--repo",
        repository,
        "--job",
        String(job.id),
        "--attempt",
        String(job.run_attempt),
        "--log",
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
  } catch {
    // Old job logs expire. Without them we can only dispatch a fresh build from the publisher.
    return "";
  }
}

function copiedPublishersBundle(preflight, publisher, repository, readLog) {
  const passed = (name) =>
    preflight.steps.some((step) => step.name === name && step.conclusion === "success");
  if (
    passed("Upload staged macOS build") &&
    passed(`Download staged macOS build for publisher ${publisher}`)
  )
    return true;
  if (
    passed("Upload signed macOS build") &&
    passed(`Download signed macOS build for publisher ${publisher}`)
  )
    return true;
  if (!passed("Upload JS bundle")) return false;
  if (passed(`Download JS bundle from publisher ${publisher}`)) return true;

  const step = ["Download the release's JS bundle", "Download the publisher's JS bundle"].find(
    passed,
  );
  if (!step) return false;
  // gh labels each line with its job and step. Read only the download action's runner-printed inputs.
  const prefix = `Preflight\t${step}\t`;
  const lines = readLog(repository, preflight)
    .split(/\r?\n/)
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z /, ""));
  const start = lines.findIndex((line) => /^##\[group\]Run actions\/download-artifact@/.test(line));
  const end = lines.indexOf("##[endgroup]", start + 1);
  if (start < 0 || end < 0 || lines[start + 1] !== "with:") return false;
  const inputs = new Map();
  for (const line of lines.slice(start + 2, end)) {
    if (!line.startsWith("  ")) break;
    const match = /^  ([a-z-]+): (.*)$/.exec(line);
    if (!match || inputs.has(match[1])) return false;
    inputs.set(match[1], match[2]);
  }
  return (
    inputs.get("name") === "js-bundle" &&
    inputs.get("run-id") === String(publisher) &&
    !inputs.get("artifact-ids") &&
    (inputs.get("repository") ?? repository) === repository
  );
}

// GitHub cancels a job it finds no runner for after about 15 minutes, before any step ran.
function gotNoRunner(jobs) {
  const failed = jobs.filter((job) =>
    ["failure", "cancelled", "timed_out"].includes(job.conclusion),
  );
  return (
    failed.length > 0 && failed.every((job) => !job.runner_id && (job.steps ?? []).length === 0)
  );
}

function nextRunner(runners, missed) {
  const index = runners.indexOf(missed);
  return index < 0 ? undefined : runners[(index + 1) % runners.length];
}

function alternateMacosRunner(jobs, runners = MACOS_ARM64_RUNNERS) {
  const runner = missingMacosRunner(jobs, runners);
  return runner && nextRunner(runners, runner);
}

function macosRunnerLabel(job, runners = MACOS_RUNNERS) {
  return runners.find((label) => job.labels?.includes(label));
}

function missingMacosRunner(jobs, runners = MACOS_RUNNERS) {
  for (const job of jobs) {
    const label = macosRunnerLabel(job, runners);
    if (label && gotNoRunner([job])) return label;
  }
  return undefined;
}

function macosRunnerFailure(jobs) {
  const runner = missingMacosRunner(jobs);
  return runner && `${runner}: no hosted runner was acquired`;
}

function failedOnRunner(job) {
  return job.conclusion === "failure" && (Boolean(job.runner_id) || (job.steps ?? []).length > 0);
}

function supportsRunnerInput(preflight) {
  return Boolean(
    preflight?.steps?.some(
      (step) =>
        step.name === "Identify the published tag and runner" && step.conclusion === "success",
    ),
  );
}

function supportsSignRunner(preflight) {
  return Boolean(
    preflight?.steps?.some(
      (step) => step.name === "Select hosted macOS runners" && step.conclusion === "success",
    ),
  );
}

function supportsStageResume(preflight) {
  return Boolean(
    preflight?.steps?.some(
      (step) => step.name === "Select build stage" && step.conclusion === "success",
    ),
  );
}

function runnerFallback(jobs, preflight, { requireRunnerInput = false } = {}) {
  const missed = jobs.find((job) => macosRunnerLabel(job) && gotNoRunner([job]));
  if (!missed) return {};
  if (supportsSignRunner(preflight)) {
    if (missed.name === SIGN_JOB_NAME) {
      const signRunner = alternateMacosRunner([missed], MACOS_SIGN_RUNNERS);
      return signRunner ? { signRunner } : {};
    }
    const runner = alternateMacosRunner([missed], MACOS_ARM64_RUNNERS);
    return runner ? { runner } : {};
  }
  if (!requireRunnerInput || supportsRunnerInput(preflight)) {
    const runner = alternateMacosRunner([missed], LEGACY_MACOS_ARM64_RUNNERS);
    return runner ? { runner } : {};
  }
  return {};
}

function reusableMacosStage(jobs, missed, history = jobs) {
  if (!macosRunnerLabel(missed) || !gotNoRunner([missed])) return undefined;
  const stage = MACOS_STAGES[missed.name];
  if (!stage) return undefined;
  const uploaded = jobs.find(
    (job) =>
      job.conclusion === "success" &&
      job.steps?.some(
        (step) =>
          (step.name === stage.uploadStep || step.name === stage.preflightUploadStep) &&
          step.conclusion === "success",
      ),
  );
  if (!uploaded) return undefined;
  // GitHub assigns new higher job IDs to carried-forward jobs on reruns, so comparing against
  // uploaded.id breaks on attempt >= 2. A downstream job only queues after its upstream passes.
  const alreadyRetried = history.some(
    (job) => job.name === missed.name && job.id < missed.id && gotNoRunner([job]),
  );
  return alreadyRetried ? undefined : stage.artifacts;
}

/**
 * Picks the furthest verified macOS build stage (`verify`, `sign`, or `build`) that a fresh
 * dispatch for `(tag, sha)` can resume from without discarding completed work when switching
 * hosted runner images.
 */
function macosStagePlan(tag, sha, options) {
  const {
    repository,
    defaultBranch,
    api = githubApi,
    now = Date.now(),
    readLog = readPreflightLog,
    currentRunId,
  } = options;
  const publisher = macosPublisherRun(tag, sha, { repository, defaultBranch, api });
  const repo = `repos/${repository}`;
  const title = macosTitle(tag);
  const completedRuns = listPages(
    api,
    `${repo}/actions/workflows/${MACOS_WORKFLOW}/runs?event=workflow_dispatch&head_sha=${sha}`,
    "workflow_runs",
  )
    .filter(
      (r) =>
        r.repository?.full_name === repository &&
        r.head_repository?.full_name === repository &&
        r.event === "workflow_dispatch" &&
        r.head_branch === tag &&
        r.head_sha === sha &&
        r.display_title === title &&
        r.status === "completed" &&
        String(r.id) !== String(currentRunId),
    )
    .sort((a, b) => b.id - a.id);

  let verifyDisqualified = false;
  let signDisqualified = false;
  let signCandidate;

  for (const run of completedRuns) {
    const jobs = listPages(api, `${repo}/actions/runs/${run.id}/jobs?filter=all`, "jobs");
    const latest = new Map();
    for (const job of jobs) {
      if (!latest.has(job.name) || latest.get(job.name).id < job.id) latest.set(job.name, job);
      if (job.name === "Desktop macOS arm64 / Verify" && failedOnRunner(job)) {
        verifyDisqualified = true;
      }
      if (job.name === "Desktop macOS arm64 / Sign macOS arm64" && failedOnRunner(job)) {
        signDisqualified = true;
      }
    }
    const preflight = latest.get("Preflight");
    if (preflight?.conclusion !== "success") continue;
    const latestJobs = [...latest.values()];
    const hasUpload = (stage) =>
      latestJobs.some(
        (job) =>
          job.conclusion === "success" &&
          job.steps?.some(
            (step) =>
              (step.name === stage.uploadStep || step.name === stage.preflightUploadStep) &&
              step.conclusion === "success",
          ),
      );
    let verified;
    const isVerified = () => {
      verified ??= copiedPublishersBundle(preflight, publisher, repository, readLog);
      return verified;
    };

    const verifyStage = MACOS_STAGES["Desktop macOS arm64 / Verify"];
    if (
      !verifyDisqualified &&
      hasUpload(verifyStage) &&
      verifyStage.artifacts.every((name) => availableArtifact(repo, run.id, name, api, now)) &&
      isVerified()
    ) {
      return {
        startStage: verifyStage.startStage,
        publisher,
        sourceRun: run.id,
        artifact: verifyStage.artifacts[0],
      };
    }

    const signStage = MACOS_STAGES["Desktop macOS arm64 / Sign macOS arm64"];
    if (
      !signDisqualified &&
      !signCandidate &&
      hasUpload(signStage) &&
      signStage.artifacts.every((name) => availableArtifact(repo, run.id, name, api, now)) &&
      isVerified()
    ) {
      signCandidate = {
        startStage: signStage.startStage,
        publisher,
        sourceRun: run.id,
        artifact: signStage.artifacts[0],
      };
      if (verifyDisqualified) break;
    }
  }

  if (signCandidate) return signCandidate;
  if (!availableArtifact(repo, publisher, "js-bundle", api, now)) {
    throw new Error(
      `Publisher ${publisher} for ${tag} has no unique available js-bundle artifact.`,
    );
  }
  return {
    startStage: "build",
    publisher,
    sourceRun: publisher,
    artifact: "js-bundle",
  };
}

function macosAttemptJobs(repository, id, attempt, api) {
  return api(`repos/${repository}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`).jobs;
}

function isTaggedMacosRun(run, repository) {
  return (
    run.repository?.full_name === repository &&
    run.head_repository?.full_name === repository &&
    RELEASE_TAG.test(run.head_branch) &&
    run.display_title === macosTitle(run.head_branch)
  );
}

function arm64OutcomeTime(job) {
  const completed = Date.parse(job.completed_at);
  if (Number.isFinite(completed)) return completed;
  // An untimed assignment cannot prove that a pool recovered. Carried jobs can get
  // higher IDs on reruns, so keep a miss until a later assignment is known.
  return job.runner_id ? -Infinity : Infinity;
}

function recordArm64Outcomes(newest, jobs) {
  const observed = jobs.filter(
    (job) =>
      macosRunnerLabel(job, MACOS_ARM64_RUNNERS) &&
      ((job.runner_id && job.steps?.length) || gotNoRunner([job])),
  );
  observed.sort(
    (a, b) =>
      arm64OutcomeTime(b) - arm64OutcomeTime(a) ||
      Number(!b.runner_id) - Number(!a.runner_id) ||
      b.id - a.id,
  );
  for (const job of observed) {
    const label = macosRunnerLabel(job, MACOS_ARM64_RUNNERS);
    if (!newest.has(label)) newest.set(label, job.runner_id ? "served" : "missed");
  }
}

function leastStarvedArm64Runner(newest, missed) {
  const from = MACOS_ARM64_RUNNERS.indexOf(missed);
  const others = [...MACOS_ARM64_RUNNERS.slice(from + 1), ...MACOS_ARM64_RUNNERS.slice(0, from)];
  const observed = [...newest].filter(([label]) => others.includes(label));
  return (
    observed.find(([, outcome]) => outcome === "served")?.[0] ??
    others.find((label) => !newest.has(label)) ??
    observed.at(-1)?.[0]
  );
}

function selectMacosRunners(
  requestedRunner,
  requestedSignRunner = "auto",
  { repository, api = githubApi },
) {
  let runner;
  if (MACOS_ARM64_RUNNERS.includes(requestedRunner)) runner = requestedRunner;
  else if (requestedRunner !== "auto") throw new Error("Choose a supported hosted ARM64 runner.");

  let signRunner;
  if (MACOS_SIGN_RUNNERS.includes(requestedSignRunner)) signRunner = requestedSignRunner;
  else if (requestedSignRunner !== "auto") {
    throw new Error("Choose a supported hosted macOS signing runner.");
  }

  if (runner && signRunner) return { runner, signRunner };

  const { workflow_runs: runs } = api(
    `repos/${repository}/actions/workflows/${MACOS_WORKFLOW}/runs?event=workflow_dispatch&status=completed&per_page=6`,
  );
  const newest = new Map();
  let missed;
  // A newer pending release can replace a same-tag retry before it starts.
  for (const run of runs) {
    if (!isTaggedMacosRun(run, repository)) continue;
    const jobs = macosAttemptJobs(repository, run.id, run.run_attempt, api);

    if (!runner) {
      recordArm64Outcomes(newest, jobs);
      missed ??= [...newest].find(([, outcome]) => outcome === "missed")?.[0];
      if (!missed) {
        const ordered = [
          ...jobs.filter((job) => job.name !== SIGN_JOB_NAME),
          ...jobs.filter((job) => job.name === SIGN_JOB_NAME),
        ];
        for (const job of ordered) {
          const label = macosRunnerLabel(job, MACOS_ARM64_RUNNERS);
          if (job.runner_id && label) {
            runner = label;
            break;
          }
        }
      }
    }

    if (!signRunner) {
      const preflight = jobs.find((job) => job.name === "Preflight");
      const signJob = jobs.find((job) => job.name === SIGN_JOB_NAME);
      if (signJob && supportsSignRunner(preflight)) {
        const alternateSign = alternateMacosRunner([signJob], MACOS_SIGN_RUNNERS);
        if (alternateSign) {
          signRunner = alternateSign;
        } else {
          const label = macosRunnerLabel(signJob, MACOS_SIGN_RUNNERS);
          if (signJob.runner_id && label) {
            // Return to the Intel pool on the next fresh release after an ARM64 fallback succeeds.
            signRunner = MACOS_INTEL_RUNNERS.includes(label) ? label : MACOS_INTEL_RUNNERS[0];
          }
        }
      }
    }

    if (signRunner && (runner || newest.size === MACOS_ARM64_RUNNERS.length)) break;
  }

  return {
    runner: runner ?? (missed ? leastStarvedArm64Runner(newest, missed) : MACOS_ARM64_RUNNERS[0]),
    signRunner: signRunner ?? MACOS_INTEL_RUNNERS[0],
  };
}

function selectMacosRunner(requested, options) {
  return selectMacosRunners(requested, MACOS_INTEL_RUNNERS[0], options).runner;
}

function selectMacosSignRunner(requested, options) {
  return selectMacosRunners(MACOS_ARM64_RUNNERS[0], requested, options).signRunner;
}

function macosFailureStreak({ repository, api = githubApi }) {
  const { workflow_runs: runs } = api(
    `repos/${repository}/actions/workflows/${MACOS_WORKFLOW}/runs?event=workflow_dispatch&per_page=100`,
  );
  const versions = new Map();
  for (const run of runs) {
    const tag = run.head_branch;
    if (
      run.status !== "completed" ||
      !isTaggedMacosRun(run, repository) ||
      !["success", "failure", "timed_out"].includes(run.conclusion)
    )
      continue;
    if (!versions.has(tag) || run.conclusion === "success") versions.set(tag, run);
  }
  const streak = [];
  for (const run of versions.values()) {
    if (run.conclusion === "success") break;
    streak.push(run);
    if (streak.length === MACOS_ALERT_THRESHOLD) return streak;
  }
  return [];
}

/**
 * How to get the macOS app of `tag` built: wait, rerun a failed run, or dispatch a new one.
 * `currentRunId` and `currentAttempt` name the failing run that asks, still in progress:
 * it cannot rerun itself. Without them, the scheduled catch-up asks.
 */
function recoverMacosRun(tag, sha, options) {
  const {
    repository,
    defaultBranch,
    api = githubApi,
    now = Date.now(),
    readLog = readPreflightLog,
    currentRunId,
    currentAttempt,
    publishedAt,
  } = options;
  const repo = `repos/${repository}`;
  const title = macosTitle(tag);
  const runs = listPages(
    api,
    `${repo}/actions/workflows/${MACOS_WORKFLOW}/runs?event=workflow_dispatch&head_sha=${sha}`,
    "workflow_runs",
  )
    .filter(
      (r) =>
        r.repository?.full_name === repository &&
        r.head_repository?.full_name === repository &&
        r.event === "workflow_dispatch" &&
        r.head_sha === sha &&
        (r.display_title === title || r.display_title === `${title} (branch dispatch)`),
    )
    .sort((a, b) => b.id - a.id);
  const tagged = runs.filter((r) => r.head_branch === tag && r.display_title === title);
  // A rerun keeps its ID, so the active attempt may belong to an older run.
  const current = tagged.find(
    (r) =>
      String(r.id) === currentRunId &&
      r.run_attempt === currentAttempt &&
      r.status === "in_progress",
  );
  if (currentRunId !== undefined && !current) return { action: "wait" };
  const others = tagged.filter((r) => r !== current);
  if (others.some((r) => r.status !== "completed" || r.conclusion === "success"))
    return { action: "wait" };

  const attempts = runs.reduce((sum, { run_attempt }) => {
    if (!Number.isSafeInteger(run_attempt) || run_attempt < 1)
      throw new Error("Invalid macOS recovery attempt budget.");
    return sum + run_attempt;
  }, 0);
  if (attempts >= MACOS_MAX_ATTEMPTS)
    throw new Error(`${tag} reached its ${MACOS_MAX_ATTEMPTS}-attempt limit across macOS runs.`);
  let alternateRunner;
  let alternateSignRunner;
  let canResumeOnAlternate = false;
  if (current) {
    const currentJobs =
      options.currentJobs ?? macosAttemptJobs(repository, current.id, current.run_attempt, api);
    // A cancellation after a runner started (for example a manual cancel) must not respawn itself.
    const cancelledOnRunner = currentJobs.some(
      (job) =>
        job.conclusion === "cancelled" && (Boolean(job.runner_id) || (job.steps ?? []).length > 0),
    );
    if (cancelledOnRunner) return { action: "wait" };
    const currentPreflight = currentJobs.find((job) => job.name === "Preflight");
    const missed = currentJobs.find((job) => macosRunnerLabel(job) && gotNoRunner([job]));
    ({ runner: alternateRunner, signRunner: alternateSignRunner } = runnerFallback(
      currentJobs,
      currentPreflight,
    ));
    if (missed && MACOS_STAGES[missed.name]) {
      if (supportsStageResume(currentPreflight)) {
        const reusableStage = reusableMacosStage(currentJobs, missed, currentJobs);
        canResumeOnAlternate = Boolean(
          reusableStage?.every((name) => availableArtifact(repo, current.id, name, api, now)),
        );
      } else {
        const history =
          current.run_attempt > 1
            ? listPages(api, `${repo}/actions/runs/${current.id}/jobs?filter=all`, "jobs")
            : currentJobs;
        const reusableStage = reusableMacosStage(currentJobs, missed, history);
        // The active run cannot rerun itself. Hand recovery off before this job exits.
        if (reusableStage?.every((name) => availableArtifact(repo, current.id, name, api, now))) {
          return { action: "handoff", id: current.id };
        }
      }
    }
    if (
      attempts >= MACOS_IMMEDIATE_ATTEMPTS &&
      !alternateRunner &&
      !alternateSignRunner &&
      !gotNoRunner(currentJobs)
    ) {
      return { action: "wait" };
    }
  }
  const publisher = macosPublisherRun(tag, sha, { repository, defaultBranch, api });
  // Legacy preflight logs can take 30 seconds each. Read one only for an available
  // artifact being considered for a rerun, after cheaper checks have passed.
  const canReuse = (id, name, preflight) =>
    availableArtifact(repo, id, name, api, now) &&
    copiedPublishersBundle(preflight, publisher, repository, readLog);
  const packagingRuns = [];
  for (const run of others) {
    const jobs = listPages(api, `${repo}/actions/runs/${run.id}/jobs?filter=all`, "jobs");
    // Rerunning failed jobs can leave the successful preflight and signed build in an earlier attempt.
    const latest = new Map();
    for (const job of jobs) {
      if (!latest.has(job.name) || latest.get(job.name).id < job.id) latest.set(job.name, job);
    }
    const preflight = latest.get("Preflight");
    if (preflight?.conclusion !== "success") continue;
    const failed = [...latest.values()].filter(
      (j) =>
        j.name !== "Recover the macOS build" &&
        !["success", "skipped", "neutral"].includes(j.conclusion),
    );
    if (!failed.length) continue;
    if (!current && run === others[0] && failed.length === 1) {
      if (supportsStageResume(preflight)) {
        const reusableStage = reusableMacosStage([...latest.values()], failed[0], [
          ...latest.values(),
        ]);
        if (
          reusableStage?.every((name) => availableArtifact(repo, run.id, name, api, now)) &&
          copiedPublishersBundle(preflight, publisher, repository, readLog)
        ) {
          canResumeOnAlternate = true;
        }
      } else {
        const reusableStage = reusableMacosStage([...latest.values()], failed[0], jobs);
        if (
          reusableStage?.every((name) => availableArtifact(repo, run.id, name, api, now)) &&
          copiedPublishersBundle(preflight, publisher, repository, readLog)
        ) {
          return { action: "rerun", id: run.id };
        }
      }
    }
    // Older tags accept only the inputs their preflight advertises.
    if (!current && run === others[0]) {
      ({ runner: alternateRunner, signRunner: alternateSignRunner } = runnerFallback(
        failed,
        preflight,
        { requireRunnerInput: true },
      ));
    }
    if (failed.length === 1 && failed[0].name === "Attach to the release") {
      const signedBuild =
        [...latest.values()].some(
          (job) =>
            job.conclusion === "success" &&
            job.steps?.some(
              (step) => step.name === "Upload build artifacts" && step.conclusion === "success",
            ),
        ) ||
        (preflight.steps?.some(
          (step) => step.name === "Upload signed macOS build" && step.conclusion === "success",
        ) &&
          latest.get("Desktop macOS arm64 / Verify")?.conclusion === "success");
      if (signedBuild && canReuse(run.id, "desktop-mac-arm64", preflight))
        return { action: "rerun", id: run.id };
    } else {
      packagingRuns.push({ id: run.id, preflight });
    }
  }
  if (
    (alternateRunner || alternateSignRunner) &&
    (canResumeOnAlternate || availableArtifact(repo, publisher, "js-bundle", api, now))
  ) {
    return {
      action: "dispatch",
      id: publisher,
      ...(alternateRunner ? { runner: alternateRunner } : {}),
      ...(alternateSignRunner ? { signRunner: alternateSignRunner } : {}),
    };
  }
  // Rerun packaging only after every candidate for attaching an existing signed build has been checked.
  for (const { id, preflight } of packagingRuns) {
    if (canReuse(id, "js-bundle", preflight)) return { action: "rerun", id };
  }
  if (!Number.isFinite(publishedAt)) throw new Error(`Release ${tag} has no publication time.`);
  // The release dispatches its own first build; give that dispatch time to appear.
  if (!current && now - publishedAt < 600_000) return { action: "wait" };
  if (!availableArtifact(repo, publisher, "js-bundle", api, now)) {
    throw new Error(
      `No recoverable macOS artifact and no unique available js-bundle from publisher ${publisher} for ${tag}.`,
    );
  }
  return { action: "dispatch", id: publisher };
}

function readReleaseAsset(repository, id) {
  return execFileSync(
    "gh",
    ["api", "-H", "Accept: application/octet-stream", `repos/${repository}/releases/assets/${id}`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 30_000 },
  );
}

/**
 * The macOS recovery of the latest release, with its tag: done once the release serves its
 * own latest-mac.yml (until then it carries the previous release's), else recoverMacosRun's
 * plan. Macs update only to the latest release, so older ones are left alone.
 */
function recoverLatestMacos(options) {
  const { repository, api = githubApi } = options;
  const readAsset = options.readAsset ?? ((id) => readReleaseAsset(repository, id));
  const release = api(`repos/${repository}/releases/latest`);
  const tag = release.tag_name;
  const sha = release.target_commitish;
  if (typeof tag !== "string" || !RELEASE_TAG.test(tag) || !FULL_SHA.test(sha)) {
    throw new Error(`The latest release ${tag} at ${sha} is not a fork release.`);
  }
  const feed = (release.assets ?? []).find((asset) => asset.name === "latest-mac.yml");
  if (
    feed &&
    readAsset(feed.id)
      .split(/\r?\n/)
      .includes(`version: ${tag.slice(1)}`)
  ) {
    return { action: "done", tag };
  }
  const plan = recoverMacosRun(tag, sha, {
    ...options,
    api,
    publishedAt: Date.parse(release.published_at),
  });
  return { ...plan, tag };
}

/** The gh arguments that carry out a recovery plan, or null when it needs none. */
function macosRecoveryCommand(plan, repository, defaultBranch) {
  if (plan.action === "handoff") {
    return [
      "workflow",
      "run",
      "release-fork-retry.yml",
      "--repo",
      repository,
      "--ref",
      defaultBranch,
      "-f",
      `macos_run=${plan.id}`,
    ];
  }
  if (plan.action === "rerun") {
    return ["run", "rerun", String(plan.id), "--failed", "--repo", repository];
  }
  if (plan.action === "dispatch") {
    return [
      "workflow",
      "run",
      MACOS_WORKFLOW,
      "--repo",
      repository,
      "--ref",
      plan.tag,
      "-f",
      `version=${plan.tag.slice(1)}`,
      "-f",
      `bundle_run=${plan.id}`,
      ...(plan.runner ? ["-f", `runner=${plan.runner}`] : []),
      ...(plan.signRunner ? ["-f", `sign_runner=${plan.signRunner}`] : []),
    ];
  }
  if (plan.action === "done" || plan.action === "wait") return null;
  throw new Error(`Unexpected macOS recovery decision ${plan.action}.`);
}

function main(argv) {
  const [command, ...args] = argv;
  if (command === "public-config" && args.length <= 1) {
    const [file = ".env.example"] = args;
    process.stdout.write(`${publicConfig(fs.readFileSync(file, "utf8")).join("\n")}\n`);
    return;
  }
  if (command === "carry-macos-feed" && args.length === 2) {
    const [tag, file] = args;
    process.stdout.write(carryMacosFeed(fs.readFileSync(file, "utf8"), tag));
    return;
  }
  if (command === "macos-bundle" && args.length === 2) {
    const run = macosBundleRun(args[0], args[1], {
      repository: process.env.GITHUB_REPOSITORY,
      defaultBranch: process.env.DEFAULT_BRANCH,
    });
    process.stdout.write(`${run}\n`);
    return;
  }
  if (command === "macos-stage" && args.length === 2) {
    const plan = macosStagePlan(args[0], args[1], {
      repository: process.env.GITHUB_REPOSITORY,
      defaultBranch: process.env.DEFAULT_BRANCH,
      currentRunId: process.env.RUN_ID || undefined,
    });
    process.stdout.write(
      `run_id=${plan.publisher}\nstart_stage=${plan.startStage}\nsource_run=${plan.sourceRun}\nartifact=${plan.artifact}\n`,
    );
    return;
  }
  if (command === "macos-runner" && args.length === 1) {
    const repository = process.env.GITHUB_REPOSITORY;
    if (!repository) throw new Error("GITHUB_REPOSITORY is required.");
    process.stdout.write(`${selectMacosRunner(args[0], { repository })}\n`);
    return;
  }
  if (command === "macos-runners" && args.length === 2) {
    const repository = process.env.GITHUB_REPOSITORY;
    if (!repository) throw new Error("GITHUB_REPOSITORY is required.");
    const { runner, signRunner } = selectMacosRunners(args[0], args[1], { repository });
    process.stdout.write(`runner=${runner}\nsign_runner=${signRunner}\n`);
    return;
  }
  if (command === "recover-macos" && args.length === 0) {
    const repository = process.env.GITHUB_REPOSITORY;
    if (!repository) throw new Error("GITHUB_REPOSITORY is required.");
    const currentRunId = process.env.RUN_ID || undefined;
    const currentAttempt = Number(process.env.RUN_ATTEMPT);
    const currentJobs = currentRunId
      ? macosAttemptJobs(repository, currentRunId, currentAttempt, githubApi)
      : undefined;
    const runnerFailure = currentJobs && macosRunnerFailure(currentJobs);
    if (runnerFailure) {
      console.error(`::error::${runnerFailure}. Recovery can only request another attempt.`);
      process.exitCode = 1;
    }
    const plan = recoverLatestMacos({
      repository,
      defaultBranch: process.env.DEFAULT_BRANCH,
      currentRunId,
      currentAttempt,
      currentJobs,
    });
    const extras = [
      plan.id === undefined ? "" : ` ${plan.id}`,
      plan.runner ? ` runner=${plan.runner}` : "",
      plan.signRunner ? ` sign_runner=${plan.signRunner}` : "",
    ].join("");
    process.stdout.write(`${plan.tag}: ${plan.action}${extras}\n`);
    const ghArgs = macosRecoveryCommand(plan, repository, process.env.DEFAULT_BRANCH);
    if (ghArgs) execFileSync("gh", ghArgs, { stdio: "inherit", timeout: 60_000 });
    return;
  }
  if (command === "alert-macos-failures" && args.length === 0) {
    const repository = process.env.GITHUB_REPOSITORY;
    if (!repository) throw new Error("GITHUB_REPOSITORY is required.");
    const streak = macosFailureStreak({ repository });
    if (streak.length > 0) {
      const failures = streak.map(({ head_branch, id, run_attempt }) => {
        const failure = macosRunnerFailure(
          macosAttemptJobs(repository, id, run_attempt, githubApi),
        );
        return `${head_branch} (https://github.com/${repository}/actions/runs/${id})${failure ? ` — ${failure}` : ""}`;
      });
      throw new Error(`${streak.length} consecutive macOS releases failed: ${failures.join(", ")}`);
    }
    return;
  }
  throw new Error(
    "Usage: fork-release.cjs public-config [.env.example] | carry-macos-feed <tag> <latest-mac.yml> | macos-bundle <tag> <sha> | macos-stage <tag> <sha> | macos-runner <runner> | macos-runners <runner> <sign_runner> | recover-macos | alert-macos-failures",
  );
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

module.exports = {
  MACOS_STAGE_ARTIFACTS,
  carryMacosFeed,
  macosBundleRun,
  macosFailureStreak,
  macosRecoveryCommand,
  macosRunnerFailure,
  macosStagePlan,
  selectMacosRunner,
  selectMacosRunners,
  selectMacosSignRunner,
  publicConfig,
  recoverLatestMacos,
  recoverMacosRun,
};
