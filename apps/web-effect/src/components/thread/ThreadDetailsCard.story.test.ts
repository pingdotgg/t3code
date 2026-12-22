import { GitCommandError, GitRefName, ThreadId, type VcsStatusResult } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

import * as T3ServerMemory from "../../services/T3Server.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { ThreadApi } from "../../services/ThreadApi.ts";
import * as ThreadApiMemory from "../../services/ThreadApi.test-fixtures.ts";
import { Toast } from "../../ui/index.ts";
import { gitFailureMessage, RunGitAction } from "./gitRun.ts";
import {
  FollowBranch,
  LoadBranchChanges,
  ReadCheckoutAfterCancel,
  RefreshVcsStatus,
  SwitchThreadRef,
  ThreadDetailsCard,
  ThreadDetailsCardMessage,
} from "./ThreadDetailsCard.ts";

const status = (insertions: number, overrides: Partial<VcsStatusResult> = {}): VcsStatusResult => ({
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: GitRefName.make("t3/feature"),
  hasWorkingTreeChanges: insertions > 0,
  workingTree: { files: [], insertions, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
  ...overrides,
});

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId: LOCAL_ENVIRONMENT_ID,
  cwd: "/repo",
  environmentLabel: "Local",
  scripts: [],
  belowFind: false,
  branch: "t3/feature",
  worktreePath: null,
};

const story = (vcs: VcsStatusResult) =>
  Effect.gen(function* () {
    const s = yield* Story.make(ThreadDetailsCard, props);
    s.keepPending("access")
      .keepPending("config")
      .keepPending("remoteOpen")
      .keepPending("remoteEditors")
      .keepPending("settings")
      .keepPending("relations")
      .keepPending("facts")
      .loaded("vcs", vcs)
      .expectExact(LoadBranchChanges)
      .resolve(LoadBranchChanges, ThreadDetailsCardMessage.LoadedBranchChanges({ changes: null }));
    return s;
  });

describe("ThreadDetailsCard", () => {
  it.effect("loads the branch diff once per git status revision", () =>
    Effect.gen(function* () {
      const s = yield* story(status(1));
      // A push with the same working tree reads nothing again; a changed one does.
      s.loaded("vcs", status(1));
      assert.lengthOf(s.pending, 0);
      s.loaded("vcs", status(2))
        .expectExact(LoadBranchChanges)
        .resolve(
          LoadBranchChanges,
          ThreadDetailsCardMessage.LoadedBranchChanges({ changes: null }),
        );
    }),
  );

  it.effect("asks before pushing to the default branch, then pushes the confirmed branch", () =>
    Effect.gen(function* () {
      const s = yield* story(
        status(0, { isDefaultRef: true, refName: GitRefName.make("main"), aheadCount: 1 }),
      );
      s.send(ThreadDetailsCardMessage.PressedQuickAction({ action: "push" }));
      assert.lengthOf(s.pending, 0);
      assert.strictEqual(s.model.pendingDefaultBranch?.branch, "main");

      s.send(
        ThreadDetailsCardMessage.PressedContinueDefaultBranch({ featureBranch: false }),
      ).expectExact(RunGitAction);
      assert.isNull(s.model.pendingDefaultBranch);
      assert.deepInclude(s.pending[0]!.command.args, {
        run: {
          action: "push",
          commitMessage: "",
          featureBranch: false,
          expectedBranch: "main",
          filePaths: null,
        },
      });
      s.end(RunGitAction);
    }),
  );

  it.effect(
    "a stopped push follows its new branch only while it is still checked out, as apps/web (#57973)",
    () =>
      Effect.gen(function* () {
        const s = yield* story(status(0, { aheadCount: 1 }));
        const cancelWith = (refName: string | null) => {
          s.send(ThreadDetailsCardMessage.PressedQuickAction({ action: "push" })).expectExact(
            RunGitAction,
          );
          s.send(
            ThreadDetailsCardMessage.ProgressedGitAction({
              progress: { ...s.model.gitProgress!, createdBranch: "t3/new-branch" },
            }),
          );
          s.send(ThreadDetailsCardMessage.PressedCancelGitAction());
          s.resolve(RefreshVcsStatus, Component.noop).resolve(
            ReadCheckoutAfterCancel,
            ThreadDetailsCardMessage.ReadCheckoutAfterCancel({ branch: "t3/new-branch", refName }),
          );
        };
        // The checkout moved on before the re-read: the thread stays where it was.
        cancelWith("t3/feature");
        assert.lengthOf(s.pending, 0);
        cancelWith("t3/new-branch");
        assert.deepStrictEqual(
          s.pending.map(({ command }) => ({ name: command.name, args: command.args })),
          [
            {
              name: "t3/thread/FollowBranch",
              args: { threadId: props.threadId, branch: "t3/new-branch" },
            },
          ],
        );
        s.resolve(FollowBranch, Component.noop);
      }),
  );

  it.effect("stops a running push on Cancel, but not a commit, as apps/web (#57973)", () =>
    Effect.gen(function* () {
      const s = yield* story(status(0, { aheadCount: 1 }));
      const cancellable = () => s.model.gitProgress?.cancellable;
      s.send(ThreadDetailsCardMessage.PressedQuickAction({ action: "push" })).expectExact(
        RunGitAction,
      );
      assert.isTrue(cancellable());
      s.send(ThreadDetailsCardMessage.PressedCancelGitAction());
      assert.isNull(s.model.gitProgress);
      assert.deepStrictEqual(
        s.interrupted.map((command) => command.name),
        ["t3/thread/RunGitAction"],
      );
      s.resolve(RefreshVcsStatus, Component.noop);

      s.send(
        ThreadDetailsCardMessage.RequestedCommit({
          message: "Fix the thing",
          featureBranch: false,
          filePaths: null,
        }),
      );
      assert.isFalse(cancellable());
      s.send(ThreadDetailsCardMessage.PressedCancelGitAction());
      assert.isFalse(cancellable());
      s.end(RunGitAction);
    }),
  );

  it.effect("runs a dialog commit in the row and offers the message again when it fails", () =>
    Effect.gen(function* () {
      const s = yield* story(status(3));
      s.send(
        ThreadDetailsCardMessage.RequestedCommit({
          message: "Fix the thing",
          featureBranch: false,
          filePaths: null,
        }),
      ).expectExact(RunGitAction);
      assert.isFalse(s.model.commitOpen);
      assert.isNotNull(s.model.gitProgress);

      s.next(
        RunGitAction,
        ThreadDetailsCardMessage.FailedGitAction({ pull: false, message: "hook failed" }),
      )
        // As apps/web's `data.threadRef`: the toast shows only while its thread is open.
        .sent(
          Toast.ScopedOwner,
          Toast.addScoped(
            scopedThreadKey({
              environmentId: LOCAL_ENVIRONMENT_ID,
              threadId: ThreadId.make("thread-1"),
            }),
            {
              id: "git-action-failed:/repo",
              variant: "error",
              title: "Action failed",
              description: "hook failed",
              timeout: 0,
            },
          ),
        )
        .end(RunGitAction);
      assert.isNull(s.model.gitProgress);
      assert.strictEqual(s.model.commitDraft, "Fix the thing");
    }),
  );
});

describe("SwitchThreadRef", () => {
  it.effect("moves the thread into the worktree that has the picked ref checked out", () =>
    Effect.gen(function* () {
      const moves = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const feature = {
        name: GitRefName.make("feature"),
        current: true,
        isDefault: false,
        worktreePath: "/worktrees/feature",
      };
      const api = Layer.effect(
        ThreadApi,
        Effect.map(ThreadApi, (base) => ({
          ...base,
          vcsRefs: () =>
            Effect.succeed({
              refs: [feature],
              isRepo: true,
              hasPrimaryRemote: false,
              nextCursor: null,
              totalCount: 1,
            }),
          moveThreadCheckout: (input: unknown) => Ref.update(moves, (all) => [...all, input]),
        })),
      ).pipe(Layer.provide(ThreadApiMemory.layerMemory));
      const result = yield* SwitchThreadRef.make({
        threadId: ThreadId.make("thread-1"),
        cwd: "/workspace/codething-mvp",
        worktreePath: null,
        projectCheckoutRoot: "/workspace/codething-mvp",
        ref: { ...feature, current: false },
        stopSession: true,
        turnRunning: false,
        locale: "en",
      }).effect.pipe(
        Effect.provide(
          SwitchThreadRef.layer.pipe(
            Layer.provide(Layer.mergeAll(api, T3ServerMemory.makeMemory())),
          ),
        ),
      );
      assert.deepStrictEqual(result, ThreadDetailsCardMessage.CompletedAction());

      // During a turn the move is refused, as apps/web's branch picker refuses it.
      const blocked = yield* SwitchThreadRef.make({
        threadId: ThreadId.make("thread-1"),
        cwd: "/workspace/codething-mvp",
        worktreePath: null,
        projectCheckoutRoot: "/workspace/codething-mvp",
        ref: { ...feature, current: false },
        stopSession: true,
        turnRunning: true,
        locale: "en",
      }).effect.pipe(
        Effect.provide(
          SwitchThreadRef.layer.pipe(
            Layer.provide(Layer.mergeAll(api, T3ServerMemory.makeMemory())),
          ),
        ),
      );
      assert.deepStrictEqual(
        blocked,
        ThreadDetailsCardMessage.FailedAction({
          message: "Stop the current turn to switch worktrees.",
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(moves), [
        {
          threadId: "thread-1",
          branch: "feature",
          worktreePath: "/worktrees/feature",
          stopSession: true,
        },
      ]);
    }),
  );
});

it("a Git failure toast shows the reason, not the internal operation and folder, as apps/web (#56148)", () => {
  const error = new GitCommandError({
    operation: "GitCore.pull",
    command: "git pull",
    cwd: "/repo",
    detail: "Your local changes would be overwritten by merge.",
  });
  assert.strictEqual(gitFailureMessage(error), "Your local changes would be overwritten by merge.");
  assert.strictEqual(gitFailureMessage(new Error("offline")), "offline");
});
