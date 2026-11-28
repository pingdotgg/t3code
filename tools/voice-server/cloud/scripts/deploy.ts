// Deploys origin/main to production, https://gils-voice.gils.workers.dev (no staging instance).
// Refuses another branch (a detached checkout of origin/main is fine), a dirty tree or a commit that
// is not origin/main, so unmerged work never becomes the transcription every host relies on.
import * as NodeChildProcess from "node:child_process";

const target = { branch: "main", url: "https://gils-voice.gils.workers.dev/health" };

const fail = (message: string): never => {
  console.error(`deploy: ${message}`);
  process.exitCode = 1;
  throw new Error(message);
};

const git = (args: string) => {
  try {
    return NodeChildProcess.execSync(`git ${args}`, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    return fail(
      `git ${args} failed: ${String((error as { stderr?: unknown }).stderr ?? error).trim()}`,
    );
  }
};
const run = (cmd: string) => {
  console.log(`\n> ${cmd}`);
  NodeChildProcess.execSync(cmd, { stdio: "inherit" });
};

git(`fetch --quiet origin ${target.branch}`);
const branch = git("rev-parse --abbrev-ref HEAD");
if (branch !== "HEAD" && branch !== target.branch)
  fail(`Deploy runs from '${target.branch}', this checkout is on '${branch}'.`);
if (git("status --porcelain")) fail("The working tree is not clean. Commit or stash first.");
const head = git("rev-parse HEAD");
const remote = git(`rev-parse origin/${target.branch}`);
if (head !== remote)
  fail(
    `HEAD ${head.slice(0, 7)} is not origin/${target.branch} (${remote.slice(0, 7)}). Pull first.`,
  );

try {
  run("pnpm check");
  run("pnpm exec wrangler deploy");
} catch (error) {
  fail(`Deploy failed (${(error as { status?: number }).status ?? String(error)}).`);
}
console.log(`\nDeployed production: ${target.url}`);
