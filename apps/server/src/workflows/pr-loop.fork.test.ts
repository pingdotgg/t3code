/* oxlint-disable effecttsgo/node-builtin-import -- workflow engine test sets up real git repos on disk */
// fork/workflows/pr-loop.ts in the real engine: loaded by WorkflowRuntime from a workflows folder, with real git (a bare
// origin GitHub's address names, reached through a stand-in for ssh), stand-in agents, forge and thread usage. The PR
// loop has no budget of its own, so it has no spend cap to test; its bounds are the gate's rounds and the stall breaker.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import { WorkflowForge, unavailable } from "./WorkflowForge.ts";
import { WorkflowHome } from "./WorkflowHome.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import { type ThreadUsage, WorkflowThreads } from "./WorkflowThreads.ts";
import * as Workflows from "./Workflows.ts";

const WORKFLOWS_SRC = NodePath.resolve(import.meta.dirname, "../../../../fork/workflows");

const USED: ThreadUsage = {
  turns: 1,
  inputTokens: 600,
  cachedInputTokens: 400,
  cacheCreationTokens: 0,
  outputTokens: 100,
  reasoningTokens: 0,
  incompleteTurns: 0,
  costUsd: 0.25,
  pricedUsd: 0.25,
  unpricedTokens: 0,
};

/** A run's result, as pr-loop.ts returns it. */
const LoopResult = Schema.Struct({
  status: Schema.String,
  pr: Schema.NullOr(Schema.String),
  rounds: Schema.Number,
  asks: Schema.Number,
  reason: Schema.String,
  warnings: Schema.Array(Schema.String),
});
const decodeLoopResult = Schema.decodeUnknownEffect(LoopResult);

const setup = Effect.fn("prLoopForkTest.setup")(function* (
  options: {
    /** The agent pushes one more commit as it opens the pull request, one the checks never saw. */
    readonly openPushesUnchecked?: boolean;
  } = {},
) {
  const home = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.realpathSync.native(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pr-loop-fork-")),
      ),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();

  // origin, bare, reached through a stand-in for ssh: its address is GitHub's, its repository a folder here.
  const served = NodePath.join(home, "served");
  const origin = NodePath.join(served, "acme", "web.git");
  NodeFS.mkdirSync(NodePath.dirname(origin), { recursive: true });
  git(home, "init", "-q", "--bare", "-b", "main", origin);
  const ssh = NodePath.join(home, "ssh-stand-in");
  NodeFS.writeFileSync(
    ssh,
    `#!/bin/sh\nexec sh -c "$(printf '%s' "$2" | sed -e 's#^git-#git #' -e "s#'/#'${served}/#")"\n`,
    { mode: 0o755 },
  );
  const project = NodePath.join(home, "project");
  git(
    home,
    "clone",
    "-q",
    "--config",
    `core.sshCommand=${ssh}`,
    "--config",
    "ssh.variant=simple",
    "ssh://git@github.com/acme/web.git",
    project,
  );
  git(project, "config", "user.name", "Test");
  git(project, "config", "user.email", "test@example.com");
  NodeFS.writeFileSync(NodePath.join(project, "README"), "web\n");
  git(project, "add", "README");
  git(project, "commit", "-qm", "base");
  git(project, "push", "-q", "origin", "HEAD:main");

  const workflowsDir = NodePath.join(home, "workflows");
  NodeFS.mkdirSync(workflowsDir, { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(WORKFLOWS_SRC, "pr-loop.ts"),
    NodePath.join(workflowsDir, "pr-loop.ts"),
  );
  NodeFS.cpSync(NodePath.join(WORKFLOWS_SRC, "lib"), NodePath.join(workflowsDir, "lib"), {
    recursive: true,
  });

  const database = NodeSqliteClient.layer({ filename: NodePath.join(home, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
    ),
    database,
  );

  // A pull request is its branch on origin, read live. Its one CI check fails on the first head the loop pushed, and
  // passes on any other.
  const pulls = new Map<string, { readonly branch: string; readonly failsOn: string | null }>();
  const headOf = (branch: string) => git(origin, "rev-parse", `refs/heads/${branch}`);
  const forge = WorkflowForge.of({
    ...unavailable,
    pullRequests: {
      ...unavailable.pullRequests,
      read: (address) =>
        Effect.sync(() => {
          const url = (address as { readonly url: string }).url;
          const pull = pulls.get(url)!;
          const headSha = headOf(pull.branch);
          return {
            url,
            repository: "acme/web",
            number: 1,
            state: "open",
            headBranch: pull.branch,
            headSha,
            mergeability: "mergeable",
            checks: [
              {
                name: "ci",
                status: headSha === pull.failsOn ? "failure" : "success",
                description: null,
                url: null,
              },
            ],
          } as never;
        }),
    },
  });

  // The stand-in agent, by step: it commits and answers as the step asks, and pushes nothing, as an agent in a project's
  // microVM has no credentials to push with: the workflow pushes.
  const worktreeOf = new Map<string, string>();
  const outputs = new Map<string, Schema.Json>();
  const steps: Array<string> = [];
  const briefs = new Map<string, string>();
  const commit = (tree: string, file: string, message: string) => {
    NodeFS.writeFileSync(NodePath.join(tree, file), `${file}\n`);
    git(tree, "add", file);
    git(tree, "commit", "-qm", message);
  };
  const agents = WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        const step = input.origin.step;
        steps.push(step);
        briefs.set(step, input.prompt);
        const threadId = input.thread ?? `thread-${input.origin.runId}`;
        const launch = input.launch as
          | { readonly workspace?: { readonly worktreePath?: string } }
          | undefined;
        if (launch?.workspace?.worktreePath !== undefined) {
          worktreeOf.set(threadId, launch.workspace.worktreePath);
        }
        const tree = worktreeOf.get(threadId)!;
        const branch = git(tree, "rev-parse", "--abbrev-ref", "HEAD");
        if (step === "work") {
          commit(tree, "done", "the task");
        } else if (step === "open") {
          // An agent that pushes all the same, a commit the checks never saw.
          if (options.openPushesUnchecked === true) {
            commit(tree, "unchecked", "not checked");
            git(tree, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
          }
          const url = `https://github.com/acme/web/pull/${pulls.size + 1}`;
          pulls.set(url, {
            branch,
            failsOn: options.openPushesUnchecked === true ? null : headOf(branch),
          });
          outputs.set(input.key, { url });
        } else if (/^ci\/\d+\/fix$/.test(step)) {
          commit(tree, "ci-fix", "the CI fix");
        } else if (/^review\/\d+$/.test(step)) {
          outputs.set(input.key, { changed: false });
        }
        return { threadId, turnId: input.key };
      }),
    result: (turn) =>
      Effect.succeed({
        ending: "completed" as const,
        detail: "",
        reply: "done",
        ...(outputs.has(turn.turnId) ? { output: outputs.get(turn.turnId)! } : {}),
      }),
    interrupt: () => Effect.succeed("stopped" as const),
  });

  const runtime = Layer.effectContext(
    WorkflowRuntime.make(
      Effect.succeed((definitions) =>
        WorkflowEngine.layer(definitions).pipe(
          Layer.provide(Layer.succeed(WorkflowAgents, agents)),
          Layer.provide(Layer.succeed(WorkflowForge, forge)),
          Layer.provide(
            Layer.succeed(
              WorkflowThreads,
              // It reads usage alone: it posts nothing and asks no thread's provider.
              WorkflowThreads.of({
                usage: () => Effect.succeed(USED),
                post: () => Effect.void,
                provider: () => Effect.succeed(null),
              }),
            ),
          ),
          Layer.provide(Layer.succeed(WorkflowHome, { dir: home })),
          Layer.provide(database),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
      workflowsDir,
      Effect.succeed(true),
    ),
  );
  return { home, project, origin, git, steps, briefs, runtime };
});

const start = (project: string, key: string) =>
  Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const { runId } = yield* workflows.start(
      "pr-loop",
      { project, task: "Add the done file", command: "test -f done", reviewWaitMinutes: 0 },
      { idempotencyKey: key },
    );
    return runId;
  });

const ended = (runId: string) =>
  Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const run = yield* workflows.waitFor(
      runId,
      (one) => one.endedAt !== null || one.status === "paused",
    );
    assert.equal(run.status, "completed", `${run.status}: ${String(run.detail)}`);
    return yield* decodeLoopResult(run.result);
  });

describe("the PR loop in the engine", () => {
  it.live(
    "takes a task to a pull request whose CI failed once and was fixed, and hands it to a person to merge",
    () =>
      Effect.gen(function* () {
        const { home, project, origin, git, steps, briefs, runtime } = yield* setup();
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const runId = yield* start(project, "happy");
          const waiting = yield* workflows.waitFor(
            runId,
            (one) =>
              (one.status === "waiting" && one.detail === "ready") ||
              one.endedAt !== null ||
              one.status === "paused",
          );
          assert.equal(waiting.status, "waiting", `${waiting.status}: ${String(waiting.detail)}`);
          const ready = (yield* workflows.get(runId)).questions.find((one) => one.name === "ready");
          assert.equal(ready?.kind, "merge");
          yield* workflows.answer(runId, "ready", { choice: "leave it to you" });
          assert.deepStrictEqual(yield* ended(runId), {
            status: "ready",
            pr: "https://github.com/acme/web/pull/1",
            rounds: 2,
            asks: 1,
            reason: "",
            warnings: [],
          });
          // The workflow pushed, before the agent opened the pull request and after its CI fix: the agent's turns
          // are its work, the opening, the fix and the review, and none was asked to push.
          assert.deepStrictEqual(steps, ["work", "open", "ci/1/fix", "review/2"]);
          assert.include(briefs.get("open"), "The workflow pushed");
          for (const [step, brief] of briefs) assert.notMatch(brief, /\bPush the branch\b/, step);
          // The branch a person merges holds the fix, pushed; the worktree went when the run ended.
          const branch = `inv/${runId.slice(0, 12)}`;
          assert.equal(
            git(origin, "log", "-1", "--format=%s", `refs/heads/${branch}`),
            "the CI fix",
          );
          assert.isFalse(NodeFS.existsSync(NodePath.join(home, "loop", runId)));
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "refuses a pull request whose head isn't the commit the checks passed: nothing is handed over",
    () =>
      Effect.gen(function* () {
        const { project, runtime } = yield* setup({ openPushesUnchecked: true });
        yield* Effect.gen(function* () {
          const result = yield* ended(yield* start(project, "moved"));
          assert.equal(result.status, "failed");
          assert.include(result.reason, "the commit the checks passed");
          assert.equal(result.asks, 0);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "a run stopped while it waits for a person to merge: the worktree goes, the pushed branch stays",
    () =>
      Effect.gen(function* () {
        const { home, project, origin, git, runtime } = yield* setup();
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const runId = yield* start(project, "stopped");
          const waiting = yield* workflows.waitFor(
            runId,
            (one) =>
              (one.status === "waiting" && one.detail === "ready") ||
              one.endedAt !== null ||
              one.status === "paused",
          );
          assert.equal(waiting.status, "waiting", `${waiting.status}: ${String(waiting.detail)}`);
          yield* workflows.cancel(runId, "not needed");
          const run = yield* workflows.waitFor(runId, (one) => one.endedAt !== null);
          assert.equal(run.status, "cancelled");
          assert.isFalse(NodeFS.existsSync(NodePath.join(home, "loop", runId)));
          const branch = `inv/${runId.slice(0, 12)}`;
          assert.match(git(origin, "rev-parse", `refs/heads/${branch}`), /^[0-9a-f]{40}$/);
          assert.match(git(project, "rev-parse", "--verify", branch), /^[0-9a-f]{40}$/);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
