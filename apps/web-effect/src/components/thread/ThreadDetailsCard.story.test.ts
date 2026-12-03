import { GitRefName, ThreadId, type VcsStatusResult } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  LoadBranchChanges,
  ThreadDetailsCard,
  ThreadDetailsCardMessage,
} from "./ThreadDetailsCard.ts";

const status = (insertions: number): VcsStatusResult => ({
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

describe("ThreadDetailsCard", () => {
  it.effect("loads the branch diff once per git status revision", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadDetailsCard, props);
      s.keepPending("config")
        .keepPending("settings")
        .keepPending("relations")
        .keepPending("facts")
        .loaded("vcs", status(1))
        .expectExact(LoadBranchChanges)
        .resolve(
          LoadBranchChanges,
          ThreadDetailsCardMessage.LoadedBranchChanges({ changes: null }),
        );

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
});
