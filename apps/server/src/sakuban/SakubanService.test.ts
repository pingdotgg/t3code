import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SakubanService from "./SakubanService.ts";

const TEST_GIT_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "test@local",
  GIT_COMMITTER_NAME: "Test Author",
  GIT_COMMITTER_EMAIL: "test@local",
};

const runGit = Effect.fn("SakubanService.test.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const out = yield* runner.run({
    command: "git",
    args,
    cwd,
    env: TEST_GIT_ENV,
    timeout: "30 seconds",
  });
  return out.stdout.trim();
});

const createTempGitRepo = Effect.fn("SakubanService.test.createTempGitRepo")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sakuban-test-" });
  yield* runGit(dir, ["init", "-b", "main"]);
  yield* fs.writeFileString(path.join(dir, "README.md"), "# Test Repo\n");
  yield* runGit(dir, ["add", "README.md"]);
  yield* runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
});

interface MockThreadRecords {
  readonly runs: ReadonlyArray<Partial<OrchestrationV2Run>>;
  readonly attempts: ReadonlyArray<Partial<OrchestrationV2RunAttempt>>;
  readonly providerTurns: ReadonlyArray<Partial<OrchestrationV2ProviderTurn>>;
  readonly messages: ReadonlyArray<Partial<OrchestrationV2ConversationMessage>>;
}

function makeSakubanLayer(
  projectId: ProjectId,
  workspaceRoot: string,
  thread: Partial<OrchestrationV2ThreadShell> | null = null,
  recordsByThreadId?: ReadonlyMap<ThreadId, MockThreadRecords>,
  threadsById?: ReadonlyMap<ThreadId, Partial<OrchestrationV2ThreadShell>>,
) {
  const project = {
    id: projectId,
    title: "Test Project",
    workspaceRoot,
  } as Project;

  const projectLayer = Layer.succeed(ProjectService.ProjectService, {
    getById: (id: ProjectId) =>
      Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
  } as unknown as ProjectService.ProjectService["Service"]);

  const threadLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed((threadsById?.get(threadId) ?? thread) as OrchestrationV2ThreadShell | null),
    getThreadRecords: (
      threadId: ThreadId,
      _sections?: ReadonlyArray<string>,
      filter?: {
        readonly runIds?: ReadonlyArray<RunId>;
        readonly providerTurnAttemptIds?: ReadonlyArray<RunAttemptId>;
        readonly messageRoles?: ReadonlyArray<string>;
        readonly messageRunIds?: ReadonlyArray<RunId>;
        readonly recentMessageLimit?: number;
      },
    ) => {
      const records = recordsByThreadId?.get(threadId) ?? {
        runs: [],
        attempts: [],
        providerTurns: [],
        messages: [],
      };
      const runIdSet = filter?.runIds ? new Set(filter.runIds) : null;
      const attemptIdSet = filter?.providerTurnAttemptIds
        ? new Set(filter.providerTurnAttemptIds)
        : null;
      const roleSet = filter?.messageRoles ? new Set(filter.messageRoles) : null;
      const messageRunIdSet = filter?.messageRunIds ? new Set(filter.messageRunIds) : null;

      const runs = runIdSet
        ? records.runs.filter((run) => run.id !== undefined && runIdSet.has(run.id))
        : records.runs;
      const attempts = runIdSet
        ? records.attempts.filter(
            (attempt) => attempt.runId !== undefined && runIdSet.has(attempt.runId),
          )
        : records.attempts;
      const providerTurns = attemptIdSet
        ? records.providerTurns.filter(
            (turn) =>
              turn.runAttemptId !== undefined &&
              turn.runAttemptId !== null &&
              attemptIdSet.has(turn.runAttemptId),
          )
        : records.providerTurns;
      let messages = records.messages.filter((message) => {
        if (roleSet && (message.role === undefined || !roleSet.has(message.role))) return false;
        if (
          messageRunIdSet &&
          (message.runId === undefined ||
            message.runId === null ||
            !messageRunIdSet.has(message.runId))
        ) {
          return false;
        }
        return true;
      });
      if (filter?.recentMessageLimit !== undefined) {
        messages = messages.slice(-filter.recentMessageLimit);
      }

      return Effect.succeed({ runs, attempts, providerTurns, messages });
    },
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  return SakubanService.layer.pipe(Layer.provide(projectLayer), Layer.provide(threadLayer));
}

let randomDraws = 0;
const BaseTestLayer = Layer.mergeAll(
  ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => new Uint8Array(size).fill(++randomDraws)),
  ),
);

describe("SakubanService", () => {
  it.effect("returns empty files array when spec/ does not exist", () =>
    Effect.gen(function* () {
      const repo = yield* createTempGitRepo();
      const projectId = ProjectId.make("proj-empty");
      const snapshot = yield* SakubanService.SakubanService.pipe(
        Effect.flatMap((sakuban) => sakuban.getWorkspace({ projectId })),
        Effect.provide(makeSakubanLayer(projectId, repo)),
      );
      expect(snapshot.specDir).toBe("spec");
      expect(snapshot.hasGit).toBe(true);
      expect(snapshot.git?.branch).toBe("main");
      expect(snapshot.files).toEqual([]);
    }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect("supports writeChapter create, optimistic update, and conflict on stale baseHash", () =>
    Effect.gen(function* () {
      const repo = yield* createTempGitRepo();
      const projectId = ProjectId.make("proj-write");
      const result = yield* Effect.gen(function* () {
        const sakuban = yield* SakubanService.SakubanService;
        const created = yield* sakuban.writeChapter({
          projectId,
          path: "01-intro.md",
          content: "# Intro\n\nHello world.\n",
          baseHash: null,
        });
        if (created.status !== "ok") return yield* Effect.die("expected ok");

        const updated = yield* sakuban.writeChapter({
          projectId,
          path: "01-intro.md",
          content: "# Intro\n\nUpdated body.\n",
          baseHash: created.file.hash,
        });
        if (updated.status !== "ok") return yield* Effect.die("expected ok");

        const conflict = yield* sakuban.writeChapter({
          projectId,
          path: "01-intro.md",
          content: "# Intro\n\nStale write.\n",
          baseHash: created.file.hash,
        });
        return { created, updated, conflict };
      }).pipe(Effect.provide(makeSakubanLayer(projectId, repo)));

      expect(result.created.status).toBe("ok");
      expect(result.updated.status).toBe("ok");
      expect(result.conflict.status).toBe("conflict");
      if (result.conflict.status === "conflict") {
        expect(result.conflict.current?.hash).toBe(result.updated.file.hash);
      }
    }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect("refuses path traversal and hidden chapter paths", () =>
    Effect.gen(function* () {
      const repo = yield* createTempGitRepo();
      const projectId = ProjectId.make("proj-traversal");
      const exits = yield* Effect.gen(function* () {
        const sakuban = yield* SakubanService.SakubanService;
        const traversal = yield* Effect.exit(
          sakuban.writeChapter({
            projectId,
            path: "../evil.md",
            content: "# Evil\n",
            baseHash: null,
          }),
        );
        const hidden = yield* Effect.exit(
          sakuban.writeChapter({
            projectId,
            path: ".hidden.md",
            content: "# Hidden\n",
            baseHash: null,
          }),
        );
        return { traversal, hidden };
      }).pipe(Effect.provide(makeSakubanLayer(projectId, repo)));

      expect(Exit.isFailure(exits.traversal)).toBe(true);
      expect(Exit.isFailure(exits.hidden)).toBe(true);
    }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect("renameChapter rewrites wikilinks across sibling chapters", () =>
    Effect.gen(function* () {
      const repo = yield* createTempGitRepo();
      const projectId = ProjectId.make("proj-rename");
      const renamed = yield* Effect.gen(function* () {
        const sakuban = yield* SakubanService.SakubanService;
        yield* sakuban.writeChapter({
          projectId,
          path: "01-auth.md",
          content: "# Auth\n\n## Login\n\nDetails.\n",
          baseHash: null,
        });
        yield* sakuban.writeChapter({
          projectId,
          path: "02-api.md",
          content: "# API\n\nSee [[01-auth#login]] for auth details.\n",
          baseHash: null,
        });
        return yield* sakuban.renameChapter({
          projectId,
          fromPath: "01-auth.md",
          toPath: "01-identity.md",
        });
      }).pipe(Effect.provide(makeSakubanLayer(projectId, repo)));

      expect(renamed.rewrittenPaths).toEqual(["02-api.md"]);
      const apiFile = renamed.files.find((f) => f.path === "02-api.md");
      expect(apiFile?.content).toContain("[[01-identity#login]]");
    }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect(
    "prepareLaunch creates a hidden snapshot commit for dirty spec without touching real git status",
    () =>
      Effect.gen(function* () {
        const repo = yield* createTempGitRepo();
        const projectId = ProjectId.make("proj-launch");
        const launch = yield* Effect.gen(function* () {
          const sakuban = yield* SakubanService.SakubanService;
          yield* sakuban.writeChapter({
            projectId,
            path: "01-core.md",
            content: "# Core\n\n## Engine\n\nBuild the engine.\n",
            baseHash: null,
          });
          return yield* sakuban.prepareLaunch({
            projectId,
            sectionRef: "01-core#engine",
            scope: "slice",
          });
        }).pipe(Effect.provide(makeSakubanLayer(projectId, repo)));

        expect(launch.snapshotRef).toMatch(/^refs\/t3\/sakuban-snapshots\//);
        expect(launch.baseRef).toBe(launch.snapshotRef);
        expect(launch.baseCommit).toBeTruthy();

        const snapshotContent = yield* runGit(repo, [
          "show",
          `${launch.baseCommit}:spec/01-core.md`,
        ]);
        expect(snapshotContent).toContain("Build the engine.");

        const status = yield* runGit(repo, ["status", "--porcelain", "-uall"]);
        expect(status).toContain("?? spec/01-core.md");
      }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect("checkpoint commits only spec/ files", () =>
    Effect.gen(function* () {
      const repo = yield* createTempGitRepo();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectId = ProjectId.make("proj-checkpoint");
      yield* fs.writeFileString(path.join(repo, "untracked-code.ts"), "export const x = 1;\n");

      const checkpointed = yield* Effect.gen(function* () {
        const sakuban = yield* SakubanService.SakubanService;
        yield* sakuban.writeChapter({
          projectId,
          path: "01-plan.md",
          content: "# Plan\n\nCheckpoint me.\n",
          baseHash: null,
        });
        return yield* sakuban.checkpoint({
          projectId,
          message: "spec: add plan",
        });
      }).pipe(Effect.provide(makeSakubanLayer(projectId, repo)));

      expect(checkpointed.subject).toBe("spec: add plan");
      const committedFiles = yield* runGit(repo, [
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "-r",
        checkpointed.sha,
      ]);
      expect(committedFiles).toBe("spec/01-plan.md");

      const status = yield* runGit(repo, ["status", "--porcelain"]);
      expect(status).toContain("?? untracked-code.ts");
    }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect("getThreadProposals reports no edits while a thread has no checkout to read", () =>
    Effect.gen(function* () {
      const repo = yield* createTempGitRepo();
      const projectId = ProjectId.make("proj-proposals-no-checkout");
      const threadId = ThreadId.make("thread-no-checkout");

      const baseCommit = yield* Effect.gen(function* () {
        const sakuban = yield* SakubanService.SakubanService;
        yield* sakuban.writeChapter({
          projectId,
          path: "01-core.md",
          content: '# Core\n\n## Engine <!-- section:id="engine" -->\n\nKeep me.\n',
          baseHash: null,
        });
        const launch = yield* sakuban.prepareLaunch({
          projectId,
          sectionRef: "01-core#engine",
          scope: "slice",
        });
        return launch.baseCommit;
      }).pipe(Effect.provide(makeSakubanLayer(projectId, repo)));

      const baseThread: Partial<OrchestrationV2ThreadShell> = {
        id: threadId,
        projectId,
        worktreePath: null,
        specOrigin: {
          sectionRef: "01-core#engine",
          scope: "slice",
          revision: "rev-1",
          baseCommit: baseCommit ?? undefined,
        },
      };

      const withNullBranch = yield* SakubanService.SakubanService.pipe(
        Effect.flatMap((sakuban) => sakuban.getThreadProposals({ projectId, threadId })),
        Effect.provide(makeSakubanLayer(projectId, repo, { ...baseThread, branch: null })),
      );
      expect(withNullBranch.files).toEqual([]);

      const withMissingBranch = yield* SakubanService.SakubanService.pipe(
        Effect.flatMap((sakuban) => sakuban.getThreadProposals({ projectId, threadId })),
        Effect.provide(
          makeSakubanLayer(projectId, repo, { ...baseThread, branch: "not-created-yet" }),
        ),
      );
      expect(withMissingBranch.files).toEqual([]);
    }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect(
    "getThreadTelemetry aggregates latest-run usage, avoids leaking prior runs, and bounds preview",
    () =>
      Effect.gen(function* () {
        const repo = yield* createTempGitRepo();
        const projectId = ProjectId.make("proj-telemetry");
        const threadMulti = ThreadId.make("thread-multi");
        const threadNewRun = ThreadId.make("thread-new-run");
        const threadUnavailable = ThreadId.make("thread-unavailable");

        const run1 = RunId.make("run-1");
        const run2 = RunId.make("run-2");
        const run3 = RunId.make("run-3");
        const attempt1a = RunAttemptId.make("attempt-1a");
        const attempt1b = RunAttemptId.make("attempt-1b");
        const attemptOld = RunAttemptId.make("attempt-old");
        const attempt3 = RunAttemptId.make("attempt-3");
        const startedAt = DateTime.makeUnsafe("2026-01-01T10:00:00.000Z");
        const completedAt = DateTime.makeUnsafe("2026-01-01T10:05:00.000Z");
        const longText = "A".repeat(450);

        const threadsById = new Map<ThreadId, Partial<OrchestrationV2ThreadShell>>([
          [threadMulti, { id: threadMulti, projectId, latestRunId: run1 }],
          [threadNewRun, { id: threadNewRun, projectId, latestRunId: run2 }],
          [threadUnavailable, { id: threadUnavailable, projectId, latestRunId: run3 }],
        ]);

        const recordsByThreadId = new Map<ThreadId, MockThreadRecords>([
          [
            threadMulti,
            {
              runs: [{ id: run1, startedAt, completedAt }],
              attempts: [
                { id: attempt1a, runId: run1 },
                { id: attempt1b, runId: run1 },
              ],
              providerTurns: [
                {
                  runAttemptId: attempt1a,
                  turnTokenUsage: {
                    usageScope: "main_agent",
                    hasSubagents: false,
                    usageStatus: "complete",
                    inputTokens: 1200,
                    outputTokens: 300,
                    cachedInputTokens: 400,
                  },
                },
                {
                  runAttemptId: attempt1b,
                  turnTokenUsage: {
                    usageScope: "main_agent",
                    hasSubagents: false,
                    usageStatus: "partial",
                    inputTokens: 800,
                    outputTokens: 200,
                    reasoningTokens: 150,
                  },
                },
              ],
              messages: [
                { role: "user", runId: run1, text: "Do the thing" },
                { role: "assistant", runId: run1, text: longText },
              ],
            },
          ],
          [
            threadNewRun,
            {
              runs: [{ id: run2, startedAt, completedAt: null }],
              attempts: [{ id: attemptOld, runId: run1 }],
              providerTurns: [
                {
                  runAttemptId: attemptOld,
                  turnTokenUsage: {
                    usageScope: "main_agent",
                    hasSubagents: false,
                    usageStatus: "complete",
                    inputTokens: 9999,
                    outputTokens: 8888,
                  },
                },
              ],
              messages: [{ role: "assistant", runId: run1, text: "Old run reply" }],
            },
          ],
          [
            threadUnavailable,
            {
              runs: [{ id: run3, startedAt, completedAt }],
              attempts: [{ id: attempt3, runId: run3 }],
              providerTurns: [
                {
                  runAttemptId: attempt3,
                  turnTokenUsage: {
                    usageScope: "main_agent",
                    hasSubagents: false,
                    usageStatus: "unavailable",
                  },
                },
              ],
              messages: [{ role: "assistant", runId: run3, text: "Done." }],
            },
          ],
        ]);

        const result = yield* SakubanService.SakubanService.pipe(
          Effect.flatMap((sakuban) =>
            sakuban.getThreadTelemetry({
              projectId,
              threadIds: [threadMulti, threadNewRun, threadUnavailable],
            }),
          ),
          Effect.provide(makeSakubanLayer(projectId, repo, null, recordsByThreadId, threadsById)),
        );

        expect(result.entries).toHaveLength(3);

        const multi = result.entries.find((e) => e.threadId === threadMulti)!;
        expect(multi.runId).toBe(run1);
        expect(multi.usageStatus).toBe("partial");
        expect(multi.inputTokens).toBe(2000);
        expect(multi.outputTokens).toBe(500);
        expect(multi.cachedInputTokens).toBe(400);
        expect(multi.reasoningTokens).toBe(150);
        expect(multi.latestAssistantPreview).toHaveLength(400);
        expect(multi.latestAssistantPreview?.endsWith("…")).toBe(true);

        const fresh = result.entries.find((e) => e.threadId === threadNewRun)!;
        expect(fresh.runId).toBe(run2);
        expect(fresh.usageStatus).toBeNull();
        expect(fresh.inputTokens).toBeNull();
        expect(fresh.outputTokens).toBeNull();
        expect(fresh.latestAssistantPreview).toBeNull();

        const unavail = result.entries.find((e) => e.threadId === threadUnavailable)!;
        expect(unavail.usageStatus).toBe("unavailable");
        expect(unavail.inputTokens).toBeNull();
        expect(unavail.outputTokens).toBeNull();
        expect(unavail.latestAssistantPreview).toBe("Done.");
      }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect("getThreadSpecDiff diffs target and parent changes against git baseline", () =>
    Effect.gen(function* () {
      const repo = yield* createTempGitRepo();
      const projectId = ProjectId.make("proj-spec-diff-git");
      const threadId = ThreadId.make("thread-spec-diff-git");

      const launch = yield* Effect.gen(function* () {
        const sakuban = yield* SakubanService.SakubanService;
        const created = yield* sakuban.writeChapter({
          projectId,
          path: "01-core.md",
          content: [
            '# Core <!-- section:id="core" -->',
            "Original parent.",
            "",
            '## Engine <!-- section:id="engine" -->',
            "Original target.",
          ].join("\n"),
          baseHash: null,
        });
        if (created.status !== "ok") return yield* Effect.die("expected ok");
        const prepared = yield* sakuban.prepareLaunch({
          projectId,
          sectionRef: "01-core#engine",
          scope: "slice",
        });
        yield* sakuban.writeChapter({
          projectId,
          path: "01-core.md",
          content: [
            '# Core <!-- section:id="core" -->',
            "Updated parent.",
            "",
            '## Engine <!-- section:id="engine" -->',
            "Updated target.",
          ].join("\n"),
          baseHash: created.file.hash,
        });
        return prepared;
      }).pipe(Effect.provide(makeSakubanLayer(projectId, repo)));

      const thread: Partial<OrchestrationV2ThreadShell> = {
        id: threadId,
        projectId,
        specOrigin: {
          sectionRef: "01-core#engine",
          scope: "slice",
          revision: launch.revision,
          baseCommit: launch.baseCommit ?? undefined,
        },
      };

      const diff = yield* SakubanService.SakubanService.pipe(
        Effect.flatMap((sakuban) => sakuban.getThreadSpecDiff({ projectId, threadId })),
        Effect.provide(makeSakubanLayer(projectId, repo, thread)),
      );

      expect(diff.baselineAvailable).toBe(true);
      expect(diff.targetMissing).toBe(false);
      expect(diff.sectionRef).toBe("01-core#engine");
      expect(diff.changes.map((c) => `${c.role}:${c.kind}`)).toEqual([
        "target:modified",
        "lineage:modified",
      ]);
    }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect(
    "getThreadSpecDiff falls back to stored launch prompt for parent-only edits and rejects mismatched revisions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sakuban-nogit-" });
        const projectId = ProjectId.make("proj-spec-diff-fallback");
        const threadMatch = ThreadId.make("thread-spec-diff-match");
        const threadMismatch = ThreadId.make("thread-spec-diff-mismatch");

        const launch = yield* Effect.gen(function* () {
          const sakuban = yield* SakubanService.SakubanService;
          const created = yield* sakuban.writeChapter({
            projectId,
            path: "01-core.md",
            content: [
              '# Core <!-- section:id="core" -->',
              "Original parent.",
              "",
              '## Engine <!-- section:id="engine" -->',
              "Unchanged target.",
            ].join("\n"),
            baseHash: null,
          });
          if (created.status !== "ok") return yield* Effect.die("expected ok");
          const prepared = yield* sakuban.prepareLaunch({
            projectId,
            sectionRef: "01-core#engine",
            scope: "slice",
          });
          yield* sakuban.writeChapter({
            projectId,
            path: "01-core.md",
            content: [
              '# Core <!-- section:id="core" -->',
              "Edited parent only.",
              "",
              '## Engine <!-- section:id="engine" -->',
              "Unchanged target.",
            ].join("\n"),
            baseHash: created.file.hash,
          });
          return prepared;
        }).pipe(Effect.provide(makeSakubanLayer(projectId, dir)));

        const createdAt = DateTime.makeUnsafe("2026-01-01T10:00:00.000Z");
        const threadsById = new Map<ThreadId, Partial<OrchestrationV2ThreadShell>>([
          [
            threadMatch,
            {
              id: threadMatch,
              projectId,
              specOrigin: {
                sectionRef: "01-core#engine",
                scope: "slice",
                revision: launch.revision,
              },
            },
          ],
          [
            threadMismatch,
            {
              id: threadMismatch,
              projectId,
              specOrigin: {
                sectionRef: "01-core#engine",
                scope: "slice",
                revision: "stale-revision-id",
              },
            },
          ],
        ]);
        const recordsByThreadId = new Map<ThreadId, MockThreadRecords>([
          [
            threadMatch,
            {
              runs: [],
              attempts: [],
              providerTurns: [],
              messages: [{ role: "user", text: launch.promptText, createdAt }],
            },
          ],
          [
            threadMismatch,
            {
              runs: [],
              attempts: [],
              providerTurns: [],
              messages: [{ role: "user", text: launch.promptText, createdAt }],
            },
          ],
        ]);

        const layer = makeSakubanLayer(projectId, dir, null, recordsByThreadId, threadsById);
        const [matched, mismatched] = yield* Effect.all([
          SakubanService.SakubanService.pipe(
            Effect.flatMap((s) => s.getThreadSpecDiff({ projectId, threadId: threadMatch })),
          ),
          SakubanService.SakubanService.pipe(
            Effect.flatMap((s) => s.getThreadSpecDiff({ projectId, threadId: threadMismatch })),
          ),
        ]).pipe(Effect.provide(layer));

        expect(matched.baselineAvailable).toBe(true);
        expect(matched.targetMissing).toBe(false);
        expect(matched.changes.map((c) => `${c.role}:${c.kind}`)).toEqual(["lineage:modified"]);

        expect(mismatched.baselineAvailable).toBe(false);
        expect(mismatched.targetMissing).toBe(false);
        expect(mismatched.changes).toEqual([]);
      }).pipe(Effect.provide(BaseTestLayer)),
  );

  it.effect(
    "getThreadSpecDiff resolves a moved section with explicit marker ID without reporting removed",
    () =>
      Effect.gen(function* () {
        const repo = yield* createTempGitRepo();
        const projectId = ProjectId.make("proj-spec-diff-moved");
        const threadId = ThreadId.make("thread-spec-diff-moved");

        const launch = yield* Effect.gen(function* () {
          const sakuban = yield* SakubanService.SakubanService;
          yield* sakuban.writeChapter({
            projectId,
            path: "01-auth.md",
            content: [
              '# Auth <!-- section:id="auth" -->',
              "Auth parent.",
              "",
              '## Login <!-- section:id="login-id" -->',
              "Login body.",
            ].join("\n"),
            baseHash: null,
          });
          const prepared = yield* sakuban.prepareLaunch({
            projectId,
            sectionRef: "01-auth#login-id",
            scope: "slice",
          });
          yield* sakuban.renameChapter({
            projectId,
            fromPath: "01-auth.md",
            toPath: "01-identity.md",
          });
          return prepared;
        }).pipe(Effect.provide(makeSakubanLayer(projectId, repo)));

        const thread: Partial<OrchestrationV2ThreadShell> = {
          id: threadId,
          projectId,
          specOrigin: {
            sectionRef: "01-auth#login-id",
            scope: "slice",
            revision: launch.revision,
            baseCommit: launch.baseCommit ?? undefined,
          },
        };

        const diff = yield* SakubanService.SakubanService.pipe(
          Effect.flatMap((sakuban) => sakuban.getThreadSpecDiff({ projectId, threadId })),
          Effect.provide(makeSakubanLayer(projectId, repo, thread)),
        );

        expect(diff.baselineAvailable).toBe(true);
        expect(diff.targetMissing).toBe(false);
        expect(diff.sectionRef).toBe("01-identity#login-id");
        expect(diff.changes).toEqual([]);
      }).pipe(Effect.provide(BaseTestLayer)),
  );
});
