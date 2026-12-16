/* oxlint-disable effecttsgo/node-builtin-import -- workflow engine test sets up real git repos and temp folders on disk */
// fork/workflows/team.ts in the real engine: loaded by WorkflowRuntime from a workflows folder, with real git (a bare
// origin GitHub's address names, reached through a stand-in for ssh), stand-in agents, forge and thread usage.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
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

/** Every thread's usage: $0.25, priced. */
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

/** What the assertions read of a run's result. */
const TeamResult = Schema.Struct({
  status: Schema.String,
  pr: Schema.NullOr(Schema.String),
  branch: Schema.String,
  head: Schema.NullOr(Schema.String),
  split: Schema.Boolean,
  parts: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String })),
  asks: Schema.Number,
  conflicts: Schema.Number,
  scopeViolations: Schema.Number,
  reason: Schema.String,
});
const decodeTeamResult = Schema.decodeUnknownEffect(TeamResult);

const spec = (id: string, folder: string) => ({
  id,
  title: `The ${id}`,
  scope: [folder],
  provides: [],
  uses: [],
  acceptance: [`${id} works`],
  tests: { files: [`${folder}${id}.test.ts`], command: `test -f ${folder}${id}.ts` },
});
const TWO_PARTS = {
  split: true,
  reason: "the API and the UI are apart",
  contracts: [],
  parts: [spec("api", "src/api/"), spec("ui", "src/ui/")],
};
const ONE_PART = { split: false, reason: "one file", contracts: [], parts: [] };
const WHOLE = "test -f src/api/api.ts && test -f src/ui/ui.ts";

const setup = Effect.fn("teamForkTest.setup")(function* (
  options: {
    readonly plan?: Schema.Json;
    /** Parts whose work also changes README.md, outside their scope: their merges conflict there. */
    readonly outside?: ReadonlyArray<string>;
    /** A part whose work turn never ends: told when it starts, with its run. */
    readonly hang?: { readonly part: string; readonly started: Deferred.Deferred<string> };
  } = {},
) {
  const home = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.realpathSync.native(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "team-fork-"))),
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
  // The merges the workflow makes commit as the repository's config names someone.
  git(project, "config", "user.name", "Test");
  git(project, "config", "user.email", "test@example.com");
  NodeFS.writeFileSync(NodePath.join(project, "README.md"), "web\n");
  git(project, "add", "README.md");
  git(project, "commit", "-qm", "base");
  git(project, "push", "-q", "origin", "HEAD:main");

  const workflowsDir = NodePath.join(home, "workflows");
  NodeFS.mkdirSync(workflowsDir, { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(WORKFLOWS_SRC, "team.ts"),
    NodePath.join(workflowsDir, "team.ts"),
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

  // A pull request is its branch on origin, read live, with one CI check that passes.
  const pulls = new Map<string, string>();
  const forge = WorkflowForge.of({
    ...unavailable,
    pullRequests: {
      ...unavailable.pullRequests,
      read: (address) =>
        Effect.sync(() => {
          const url = (address as { readonly url: string }).url;
          const branch = pulls.get(url)!;
          return {
            url,
            repository: "acme/web",
            number: 1,
            state: "open",
            headBranch: branch,
            headSha: git(origin, "rev-parse", `refs/heads/${branch}`),
            mergeability: "mergeable",
            checks: [{ name: "ci", status: "success", description: null, url: null }],
          } as never;
        }),
    },
  });

  // The stand-in agents, by step: they commit in their worktree and answer as the step asks.
  const worktreeOf = new Map<string, string>();
  const outputs = new Map<string, Schema.Json>();
  const hanging = new Set<string>();
  const commit = (tree: string, file: string, text: string, message: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(tree, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(tree, file), text);
    git(tree, "add", file);
    git(tree, "commit", "-qm", message);
  };
  const briefs: Array<readonly [string, string]> = [];
  const agents = WorkflowAgents.of({
    start: (input) =>
      Effect.gen(function* () {
        const step = input.origin.step;
        briefs.push([step, input.prompt]);
        const threadId = input.thread ?? `thread-${input.origin.runId}-${step}`;
        const launch = input.launch as
          | { readonly workspace?: { readonly worktreePath?: string } }
          | undefined;
        if (launch?.workspace?.worktreePath !== undefined) {
          worktreeOf.set(threadId, launch.workspace.worktreePath);
        }
        const tree = worktreeOf.get(threadId)!;
        if (step === "plan") {
          outputs.set(input.key, options.plan ?? TWO_PARTS);
        } else if (step === "work" && /\/part-\d+-\d+$/.test(tree)) {
          const id = /Your part, `([^`]+)`/.exec(input.prompt)![1]!;
          const folder = /included: `([^`]+)`/.exec(input.prompt)![1]!;
          if (options.hang?.part === id) {
            hanging.add(input.key);
            yield* Deferred.succeed(options.hang.started, input.origin.runId);
          } else {
            commit(tree, `${folder}${id}.ts`, `${id}\n`, `the ${id}`);
            if (options.outside?.includes(id) === true) {
              commit(tree, "README.md", `${id} was here\n`, "outside its scope");
            }
            outputs.set(input.key, {
              summary: `Did the ${id}.`,
              outOfScope: [],
              contractChanges: [],
            });
          }
        } else if (step === "work") {
          // One part, no planner's split: the whole task in the integration worktree.
          commit(tree, "src/api/api.ts", "api\n", "the task");
          commit(tree, "src/ui/ui.ts", "ui\n", "the task");
        } else if (step === "scope") {
          outputs.set(input.key, {
            summary: "Kept it.",
            outOfScope: ["README.md needs a line"],
            contractChanges: [],
          });
        } else if (/^merge\/[^/]+(\/\d+)?\/resolve\/\d+$/.test(step)) {
          NodeFS.writeFileSync(NodePath.join(tree, "README.md"), "both\n");
          git(tree, "add", "README.md");
          git(tree, "commit", "-q", "--no-edit");
        } else if (step === "wire") {
          commit(tree, "src/index.ts", "wired\n", "the wiring");
          outputs.set(input.key, { summary: "Joined the API and the UI in src/index.ts." });
        } else if (step === "open") {
          // It pushes nothing, as an agent in a project's microVM has no credentials to: the workflow pushed.
          const branch = git(tree, "rev-parse", "--abbrev-ref", "HEAD");
          const url = `https://github.com/acme/web/pull/${pulls.size + 1}`;
          pulls.set(url, branch);
          outputs.set(input.key, { url });
        } else if (step.startsWith("review/")) {
          outputs.set(input.key, { changed: false });
        }
        return { threadId, turnId: input.key };
      }),
    result: (turn) =>
      hanging.has(turn.turnId)
        ? Effect.never
        : Effect.succeed({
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
  return { home, project, origin, git, briefs, runtime };
});

const start = (project: string, key: string, input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const { runId } = yield* workflows.start(
      "team",
      { project, task: "Add search\nto the app", ...input },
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
    return yield* decodeTeamResult(run.result);
  });

const asked = (runId: string, name: string) =>
  Effect.gen(function* () {
    const workflows = yield* Workflows.Workflows;
    const run = yield* workflows.waitFor(
      runId,
      (one) =>
        (one.status === "waiting" && one.detail === name) ||
        one.endedAt !== null ||
        one.status === "paused",
    );
    assert.equal(run.status, "waiting", `${run.status}: ${String(run.detail)}`);
    return (yield* workflows.get(runId)).questions.find((question) => question.name === name)!;
  });

describe("the team workflow in the engine", () => {
  it.live(
    "plans, runs its parts, merges and wires them, checks the whole and hands the pull request to a person to merge",
    () =>
      Effect.gen(function* () {
        const { home, project, origin, git, briefs, runtime } = yield* setup();
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const runId = yield* start(project, "happy", {
            command: `${WHOLE} && test -f src/index.ts`,
            reviewWaitMinutes: 0,
          });
          const ready = yield* asked(runId, "ready");
          assert.equal(ready.kind, "merge");
          yield* workflows.answer(runId, "ready", { choice: "leave it to you" });
          const result = yield* ended(runId);
          assert.equal(result.status, "ready", result.reason);
          assert.equal(result.pr, "https://github.com/acme/web/pull/1");
          assert.equal(result.split, true);
          assert.deepStrictEqual(
            result.parts.map((part) => [part.id, part.state]),
            [
              ["api", "done"],
              ["ui", "done"],
            ],
          );
          assert.equal(result.conflicts, 0);
          // The branch a person merges is the one the checks passed, pushed to origin and kept here.
          const branch = `inv/${runId.slice(0, 12)}`;
          assert.equal(result.branch, branch);
          assert.equal(git(origin, "rev-parse", `refs/heads/${branch}`), result.head);
          assert.equal(git(project, "rev-parse", branch), result.head);
          const merged = git(project, "log", "--format=%s", `main..${branch}`).split("\n");
          assert.include(merged, "Merge part api: The api");
          assert.include(merged, "Merge part ui: The ui");
          assert.include(merged, "the wiring");
          assert.isFalse(NodeFS.existsSync(NodePath.join(home, "team", runId)));
          assert.deepStrictEqual(yield* workflows.stored(`team/${runId}/`), []);
          // The workflow pushed it: no agent was asked to push, and the one that opened it was told it was pushed.
          for (const [step, brief] of briefs) assert.notMatch(brief, /\bPush the branch\b/, step);
          assert.include(briefs.find(([step]) => step === "open")?.[1], "The workflow pushed");
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("sends a part's merge that conflicts to the integrator, who resolves it", () =>
    Effect.gen(function* () {
      const { project, git, runtime } = yield* setup({ outside: ["api", "ui"] });
      yield* Effect.gen(function* () {
        const runId = yield* start(project, "conflict", { command: WHOLE, deliver: "branch" });
        const result = yield* ended(runId);
        assert.equal(result.status, "tested", result.reason);
        assert.equal(result.conflicts, 1);
        assert.equal(result.scopeViolations, 2);
        // Both parts' lines, as the integrator resolved them.
        assert.equal(git(project, "show", `${result.branch}:README.md`), "both");
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "stops at its spend cap: the planner spends the run's budget, a person gives up, and no part starts",
    () =>
      Effect.gen(function* () {
        const { project, runtime } = yield* setup({ plan: ONE_PART });
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const runId = yield* start(project, "spend", {
            command: WHOLE,
            deliver: "branch",
            budget: { totalUsd: 0.2 },
          });
          const spend = yield* asked(runId, "split/spend/ask");
          assert.equal(spend.kind, "spend");
          yield* workflows.answer(runId, "split/spend/ask", { choice: "give up" });
          const result = yield* ended(runId);
          assert.equal(result.status, "failed");
          assert.equal(result.reason, "the budget is spent");
          assert.equal(result.asks, 1);
          const steps = (yield* workflows.get(runId)).steps.map((step) => step.name);
          assert.notInclude(steps, "work");
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "a run stopped while a part works: its parts' runs, worktrees and store entries go, and its branch stays",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<string>();
        const { home, project, git, runtime } = yield* setup({ hang: { part: "ui", started } });
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const runId = yield* start(project, "stopped", { command: WHOLE, deliver: "branch" });
          const partRun = yield* Deferred.await(started);
          yield* workflows.cancel(runId, "not needed");
          const run = yield* workflows.waitFor(runId, (one) => one.endedAt !== null);
          assert.equal(run.status, "cancelled");
          const part = yield* workflows.waitFor(partRun, (one) => one.endedAt !== null);
          assert.equal(part.status, "cancelled");
          assert.isFalse(NodeFS.existsSync(NodePath.join(home, "team", runId)));
          assert.deepStrictEqual(yield* workflows.stored(`team/${runId}/`), []);
          const branch = `inv/${runId.slice(0, 12)}`;
          assert.match(git(project, "rev-parse", "--verify", branch), /^[0-9a-f]{40}$/);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
