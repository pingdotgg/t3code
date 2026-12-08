const SYNC_LABEL = "fork-sync";
const SYNC_BRANCH_PREFIX = "fork-sync/";
const ATTEMPT_CAP = 2;
const MERGEABLE_READS = 5;
const MERGEABLE_WAIT_MS = 5_000;
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
const ACTIVE_RUN_STATUSES = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
const FORK_WORKFLOW_PREFIX = ".github/workflows/fork-";

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const attemptMarker = (tag) => `<!-- fork-sync-resolve:attempt tag=${tag} -->`;
const cappedMarker = (tag) => `<!-- fork-sync-resolve:capped tag=${tag} -->`;
const repositoryOf = (context) => `${context.repo.owner}/${context.repo.repo}`;
const botCommentsWith = (comments, marker) =>
  comments.filter(
    (comment) => comment.user?.login === "github-actions[bot]" && comment.body?.includes(marker),
  );

function isSyncPull(pull, repository) {
  return (
    pull.state === "open" &&
    pull.draft !== true &&
    pull.head?.repo?.full_name === repository &&
    typeof pull.head?.ref === "string" &&
    pull.head.ref.startsWith(SYNC_BRANCH_PREFIX) &&
    (pull.labels ?? []).some((label) => label.name === SYNC_LABEL)
  );
}

function toSyncPull(pull) {
  return { number: pull.number, sha: pull.head.sha, branch: pull.head.ref };
}

async function findSyncPull({ github, context, prNumber }) {
  const { owner, repo } = context.repo;
  const repository = repositoryOf(context);
  const run = context.payload.workflow_run;

  if (run && prNumber === undefined) {
    if (run.event !== "pull_request") return undefined;
    const open = await github.paginate(github.rest.pulls.list, {
      owner,
      repo,
      state: "open",
      head: `${owner}:${run.head_branch}`,
      per_page: 100,
    });
    const matching = open.filter(
      (pull) =>
        isSyncPull(pull, repository) &&
        pull.head.sha === run.head_sha &&
        pull.head.ref === run.head_branch,
    );
    return matching.length === 1 ? toSyncPull(matching[0]) : undefined;
  }

  const number = prNumber ?? context.payload.pull_request?.number;
  if (number === undefined) return undefined;
  const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number: number });
  return isSyncPull(pull, repository) ? toSyncPull(pull) : undefined;
}

function chooseAction({ mergeable, checks }) {
  if (mergeable === false) return "resolve-conflict";
  if (mergeable !== true) return "none";
  if (checks?.status === "completed") {
    if (checks.conclusion === "success") return "merge";
    if (FAILED_CONCLUSIONS.has(checks.conclusion)) return "resolve-checks";
  }
  return "none";
}

function countAttempts(comments, tag) {
  return botCommentsWith(comments, attemptMarker(tag)).length;
}

async function readMergeable({ github, context, pr, sleep }) {
  const { owner, repo } = context.repo;
  let pull;
  for (let read = 1; read <= MERGEABLE_READS; read++) {
    ({ data: pull } = await github.rest.pulls.get({ owner, repo, pull_number: pr }));
    if (pull.mergeable !== null) break;
    if (read < MERGEABLE_READS) await sleep(MERGEABLE_WAIT_MS);
  }
  return pull;
}

async function newestChecksRun({ github, context, sha }) {
  const { owner, repo } = context.repo;
  const { data } = await github.rest.actions.listWorkflowRuns({
    owner,
    repo,
    workflow_id: "fork-checks.yml",
    head_sha: sha,
    event: "pull_request",
    per_page: 100,
  });
  const runs = [...data.workflow_runs].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  );
  return runs[0];
}

async function decide({ github, context, core, pr, tag, manual, sleep = defaultSleep }) {
  const { owner, repo } = context.repo;
  const none = () => core.setOutput("action", "none");

  const pull = await readMergeable({ github, context, pr, sleep });
  if (!isSyncPull(pull, repositoryOf(context))) {
    core.info(`PR #${pr} is not an open sync PR.`);
    return none();
  }

  const checks = await newestChecksRun({ github, context, sha: pull.head.sha });
  const action = chooseAction({ mergeable: pull.mergeable, checks });
  core.info(
    `PR #${pr}: mergeable=${pull.mergeable}, checks=${checks?.status}/${checks?.conclusion}, action=${action}.`,
  );
  if (!action.startsWith("resolve-")) {
    core.setOutput("action", action);
    return;
  }

  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: pr,
    per_page: 100,
  });
  const attempts = countAttempts(comments, tag);

  if (attempts >= ATTEMPT_CAP && !manual) {
    if (botCommentsWith(comments, cappedMarker(tag)).length === 0) {
      await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: pr,
        body: [
          cappedMarker(tag),
          `The resolver agent tried ${ATTEMPT_CAP} times for \`${tag}\` and this PR is still not green. It stays open and nothing ships.`,
          "",
          "Ways forward:",
          "- Push a fix to the branch. It merges on its own once Fork checks pass.",
          `- Run the \`fork-sync-resolve.yml\` workflow with \`pr\` set to ${pr} for one more agent attempt.`,
          `- Remove the \`${SYNC_LABEL}\` label to take over by hand.`,
          "- Wait for the next upstream tag.",
        ].join("\n"),
      });
    }
    return none();
  }

  const attempt = attempts + 1;
  const runUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;
  await github.rest.issues.createComment({
    owner,
    repo,
    issue_number: pr,
    body: [
      attemptMarker(tag),
      `Resolver attempt ${attempt} of ${ATTEMPT_CAP} for \`${tag}\` (mode: \`${action}\`).`,
      "",
      `Run: ${runUrl}`,
    ].join("\n"),
  });
  core.setOutput("action", action);
  core.setOutput("attempt", String(attempt));
  if (action === "resolve-checks") core.setOutput("failed_run_id", String(checks.id));
}

async function mergeSyncPull({ github, context, core, pr, sha, tag }) {
  const { owner, repo } = context.repo;
  const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number: pr });
  if (!isSyncPull(pull, repositoryOf(context)) || pull.head.sha !== sha) {
    core.info(`PR #${pr} changed since it was judged; not merging.`);
    core.setOutput("merged", "false");
    return;
  }
  const { data: merge } = await github.rest.pulls.merge({
    owner,
    repo,
    pull_number: pr,
    merge_method: "merge",
    sha,
    commit_title: `Merge upstream ${tag} into main (#${pr})`,
  });
  core.setOutput("merged", "true");
  core.setOutput("merge_sha", merge.sha);
}

async function cancelInheritedRuns({ github, context, core, sha, sleep = defaultSleep }) {
  const { owner, repo } = context.repo;
  // A push starts its workflows a few seconds after the merge returns.
  await sleep(15_000);
  const runs = await github.paginate(github.rest.actions.listWorkflowRunsForRepo, {
    owner,
    repo,
    head_sha: sha,
    per_page: 100,
  });
  for (const run of runs) {
    if (run.path?.startsWith(FORK_WORKFLOW_PREFIX) || !ACTIVE_RUN_STATUSES.has(run.status)) {
      continue;
    }
    core.info(`Cancelling ${run.path} run ${run.id}.`);
    await github.rest.actions.cancelWorkflowRun({ owner, repo, run_id: run.id });
  }
}

module.exports = {
  ATTEMPT_CAP,
  isSyncPull,
  findSyncPull,
  chooseAction,
  countAttempts,
  decide,
  mergeSyncPull,
  cancelInheritedRuns,
};
