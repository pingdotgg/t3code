import { GitRefName, ThreadId, type VcsStatusResult } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { Toast } from "../../ui/index.ts";
import {
  LoadBranchChanges,
  RunGitAction,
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
  environmentId: memoryEnvironmentId,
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
        .sent(
          Toast.Owner,
          Toast.add({
            id: "git-action-failed:/repo",
            variant: "error",
            title: "Action failed",
            description: "hook failed",
            timeout: 0,
          }),
        )
        .end(RunGitAction);
      assert.isNull(s.model.gitProgress);
      assert.strictEqual(s.model.commitDraft, "Fix the thing");
    }),
  );
});
