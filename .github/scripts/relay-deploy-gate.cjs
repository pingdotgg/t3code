// Lets deploy-relay.yml skip planning production when a push cannot change it.
// It skips only on proof and plans on any doubt.
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const { readWorkspace } = require("./ci-changes.cjs");

const root = path.resolve(__dirname, "../..");
const WORKFLOW = ".github/workflows/deploy-relay.yml";
const STATUS_CONTEXT = "Relay deploy / production";

// Files outside the relay's workspace packages that decide what it installs
// and bundles, and the files that decide what this gate skips.
const SHARED_INPUTS = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".pnpmfile.cjs",
  "patches",
  "tsconfig.base.json",
  "tsconfig.effect.json",
  "vite.config.ts",
  WORKFLOW,
  ".github/scripts/relay-deploy-gate.cjs",
  ".github/scripts/ci-changes.cjs",
];

// The packages `--filter=t3code-relay...` installs. Today's graph is enough:
// a dependency added or removed since the base changed a manifest inside it.
function relayInputs(packages) {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const dirs = new Set();
  const visit = (name) => {
    const pkg = byName.get(name);
    if (!pkg || dirs.has(pkg.dir)) return;
    dirs.add(pkg.dir);
    pkg.deps.forEach(visit);
  };
  visit("t3code-relay");
  if (dirs.size === 0) throw new Error("t3code-relay is not in the workspace");
  return [...dirs, ...SHARED_INPUTS];
}

// Every job that plans or deploys production records a deployment, reruns
// included, so the newest one names the run that last touched it. Production
// matches that run's commit only if the run succeeded on its first attempt: a
// rerun can redeploy an older commit or pass on an earlier attempt's plan.
async function productionCommit({ listDeployments, listStatuses, getRun }) {
  for (const deployment of await listDeployments()) {
    const statuses = await listStatuses(deployment.id);
    const runId = statuses
      .map((status) => /\/actions\/runs\/(\d+)(?:\/|$)/.exec(status.log_url ?? "")?.[1])
      .find(Boolean);
    if (!runId) return { reason: `deployment ${deployment.id} names no workflow run` };

    const run = await getRun(Number(runId));
    // Releases deploy to the same environment.
    if (run.path !== WORKFLOW) continue;
    if (run.status !== "completed" || run.conclusion !== "success") {
      return { reason: `run ${run.id} last touched production and did not succeed` };
    }
    if (run.run_attempt !== 1) {
      return { reason: `run ${run.id} last touched production and was rerun` };
    }
    return { sha: run.head_sha };
  }
  return { reason: "no relay deployment among the newest production deployments" };
}

// Compares trees, so a blobless clone needs no file contents. A base that
// cannot be fetched or compared counts as changed.
function inputsChanged(base, head, inputs, cwd) {
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "inherit" });
  try {
    git("fetch", "--quiet", "--no-tags", "--depth=1", "--filter=blob:none", "origin", base);
    git("diff-tree", "--quiet", "-r", base, head, "--", ...inputs);
    return false;
  } catch {
    return true;
  }
}

async function decide({ github, context }) {
  if (context.eventName !== "push") return { reason: "manual runs always plan" };
  if (process.env.GITHUB_RUN_ATTEMPT !== "1") return { reason: "reruns always plan" };

  const { sha, reason } = await productionCommit({
    listDeployments: async () =>
      (
        await github.rest.repos.listDeployments({
          ...context.repo,
          environment: "production",
          per_page: 20,
        })
      ).data,
    listStatuses: async (deployment_id) =>
      (await github.rest.repos.listDeploymentStatuses({ ...context.repo, deployment_id })).data,
    getRun: async (run_id) =>
      (await github.rest.actions.getWorkflowRun({ ...context.repo, run_id })).data,
  });
  if (!sha) return { reason };
  if (inputsChanged(sha, context.sha, relayInputs(readWorkspace()), root)) {
    return { reason: `relay inputs changed since ${sha}` };
  }
  return { unchanged: true, reason: `relay inputs match ${sha}, which production runs` };
}

async function gate({ github, context, core }) {
  try {
    const { unchanged, reason } = await decide({ github, context });
    core.info(`${unchanged ? "Skipping" : "Planning"}: ${reason}.`);
    if (!unchanged) return;
    await github.rest.repos.createCommitStatus({
      ...context.repo,
      sha: context.sha,
      state: "success",
      context: STATUS_CONTEXT,
      description: "Relay production unchanged; deploy skipped.",
      target_url: `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`,
    });
    core.setOutput("unchanged", "true");
  } catch (error) {
    core.warning(`Relay deploy gate failed, planning: ${error.message}`);
  }
}

module.exports = { relayInputs, productionCommit, inputsChanged, gate };
