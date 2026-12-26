import { GitCommandError, type VcsStatusResult } from "@t3tools/contracts/git";
import { GitRefName, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Component from "effect/ui/Component";
import * as Story from "effect/ui/testing/Story";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { makePlayApp, PlayServers } from "../../../testkit/PlayApp.ts";
import { refusal } from "../../../testkit/server/Commands.ts";
import { Toast } from "../../ui/index.ts";
import { FailedCommits, failedCommitKey, reopenedCommit } from "./failedCommits.ts";
import { ExpireGitSuccess, gitFailureMessage, RunGitAction } from "./gitRun.ts";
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
          excluded: [],
        }),
      ).resolve(
        FailedCommits.set(failedCommitKey(LOCAL_ENVIRONMENT_ID, "/repo"), {
          message: "Fix the thing",
          excluded: [],
        }),
        Component.noop,
      );
      assert.isFalse(cancellable());
      s.send(ThreadDetailsCardMessage.PressedCancelGitAction());
      assert.isFalse(cancellable());
      s.end(RunGitAction);
    }),
  );

  it.effect(
    "a dialog commit keeps its message and left-out files until it lands or the dialog is cancelled, as apps/web (#64736)",
    () =>
      Effect.gen(function* () {
        const s = yield* story(status(3));
        const key = failedCommitKey(LOCAL_ENVIRONMENT_ID, "/repo");
        const kept = { message: "Fix the thing", excluded: ["later.txt"] };
        const commit = ThreadDetailsCardMessage.RequestedCommit({
          message: kept.message,
          featureBranch: false,
          filePaths: ["now.txt"],
          excluded: kept.excluded,
        });
        // Kept from the submit: the run ends with this card, as when a thread in another folder
        // opens, and the card that mounts next offers it again.
        s.send(commit).expectExact(RunGitAction, FailedCommits.set(key, kept));
        assert.isFalse(s.model.commitOpen);
        assert.isNotNull(s.model.gitProgress);
        s.resolve(FailedCommits.set(key, kept), Component.noop).shared(FailedCommits, kept);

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
        assert.deepStrictEqual(reopenedCommit(s.model.commitInFlight, kept), {
          initialMessage: "Fix the thing",
          initialExcluded: ["later.txt"],
        });

        // Cancel forgets it.
        s.send(ThreadDetailsCardMessage.PickedGitAction({ action: "commit" }))
          .keepPending("commitFiles")
          .send(ThreadDetailsCardMessage.ClosedCommitDialog())
          .expectExact(FailedCommits.set(key, null))
          .resolve(FailedCommits.set(key, null), Component.noop)
          .shared(FailedCommits, null);

        // A retry that lands forgets it too.
        s.send(commit)
          .expectExact(RunGitAction, FailedCommits.set(key, kept))
          .resolve(FailedCommits.set(key, kept), Component.noop)
          .shared(FailedCommits, kept);
        s.next(
          RunGitAction,
          ThreadDetailsCardMessage.SucceededGitAction({
            success: {
              _tag: "Action",
              title: "Committed",
              description: null,
              createdChangeRequest: false,
              createdBranch: null,
            },
          }),
        )
          .end(RunGitAction)
          .expectExact(ExpireGitSuccess, RefreshVcsStatus, FailedCommits.set(key, null));
        s.resolve(FailedCommits.set(key, null), Component.noop)
          .resolve(RefreshVcsStatus, Component.noop)
          .resolve(ExpireGitSuccess, ThreadDetailsCardMessage.ExpiredGitSuccess({ id: 1 }));
      }),
  );
});

const feature = {
  name: GitRefName.make("feature"),
  current: true,
  isDefault: false,
  worktreePath: "/worktrees/feature",
};
/** A checkout whose `feature` ref is checked out in its own worktree. */
const refsApp = makePlayApp({
  primary: {
    answers: {
      [WS_METHODS.vcsListRefs]: () => ({
        refs: [feature],
        isRepo: true,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 1,
      }),
    },
  },
});

describe("SwitchThreadRef", () => {
  it.effect("moves the thread into the worktree that has the picked ref checked out", () =>
    Effect.gen(function* () {
      const result = yield* SwitchThreadRef.make({
        threadId: ThreadId.make("thread-1"),
        cwd: "/workspace/codething-mvp",
        worktreePath: null,
        projectCheckoutRoot: "/workspace/codething-mvp",
        ref: { ...feature, current: false },
        turnRunning: false,
        locale: "en",
      }).effect.pipe(Effect.provide(Layer.fresh(SwitchThreadRef.layer)));
      assert.deepStrictEqual(result, ThreadDetailsCardMessage.CompletedAction());

      // During a turn the move is refused, as apps/web's branch picker refuses it.
      const blocked = yield* SwitchThreadRef.make({
        threadId: ThreadId.make("thread-1"),
        cwd: "/workspace/codething-mvp",
        worktreePath: null,
        projectCheckoutRoot: "/workspace/codething-mvp",
        ref: { ...feature, current: false },
        turnRunning: true,
        locale: "en",
      }).effect.pipe(Effect.provide(Layer.fresh(SwitchThreadRef.layer)));
      assert.deepStrictEqual(
        blocked,
        ThreadDetailsCardMessage.FailedAction({
          message: "Stop the current turn to switch worktrees.",
        }),
      );
      // The thread moved once, into the worktree that has the ref (it has no session to stop).
      const log = (yield* PlayServers).primary.commands.log;
      assert.deepStrictEqual(
        log.flatMap((command) =>
          command.type === "thread.metadata.update" || command.type === "provider-session.detach"
            ? [
                command.type === "thread.metadata.update"
                  ? { branch: command.branch, worktreePath: command.worktreePath }
                  : "stop",
              ]
            : [],
        ),
        [{ branch: "feature", worktreePath: "/worktrees/feature" }],
      );
    }).pipe(Effect.provide(refsApp)),
  );

  const switched: Array<string> = [];
  it.effect(
    "asks the server to move the thread before switching the shared checkout, as apps/web (#65188)",
    () =>
      Effect.gen(function* () {
        // The thread leaves its worktree for the project folder, which the server refuses while
        // the agent's background work runs there.
        const result = yield* SwitchThreadRef.make({
          threadId: ThreadId.make("thread-1"),
          cwd: "/worktrees/feature",
          worktreePath: "/worktrees/feature",
          projectCheckoutRoot: null,
          ref: {
            name: GitRefName.make("main"),
            current: false,
            isDefault: true,
            worktreePath: null,
          },
          turnRunning: false,
          locale: "en",
        }).effect.pipe(Effect.provide(Layer.fresh(SwitchThreadRef.layer)));
        assert.strictEqual(result._tag, "FailedAction");
        assert.deepStrictEqual(switched, []);
        const log = (yield* PlayServers).primary.commands.log;
        assert.isFalse(log.some((command) => command.type === "provider-session.detach"));
      }).pipe(
        Effect.provide(
          makePlayApp({
            primary: {
              answers: {
                [WS_METHODS.vcsSwitchRef]: ({ cwd }: { readonly cwd: string }) => {
                  switched.push(cwd);
                  return { refName: GitRefName.make("main") };
                },
              },
              commands: {
                decide: (command) =>
                  command.type === "thread.metadata.update"
                    ? Effect.fail(refusal(command, "background work is running", "rejected"))
                    : Effect.void,
              },
            },
          }),
        ),
      ),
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
