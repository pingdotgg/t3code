import type {
  LabServantBranch,
  LabServantCommandError,
  LabServantCommit,
  LabServantFileChange,
  LabServantGitSummary,
  LabServantRefusal,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { notImplementedFn } from "./lib/notImplemented.ts";

type GitError = LabServantCommandError | LabServantRefusal;

export interface GitSnapshot {
  readonly source: LabServantGitSummary;
  readonly environments: Readonly<Record<string, LabServantGitSummary>>;
  readonly master: string | null;
  readonly checkedAt: string | null;
  readonly remoteError: string | null;
}

/** Git in the source checkout and the environment checkouts. Port of LS Manager's `git.ts`. */
export class LabServantGit extends Context.Service<
  LabServantGit,
  {
    /** Branch, head, changes and ahead/behind; failures land in `error`, never the channel. */
    readonly inspect: (path: string) => Effect.Effect<LabServantGitSummary>;
    /** Every ready environment and the source; `remote` also fetches master first. */
    readonly snapshot: (options?: {
      readonly remote?: boolean;
    }) => Effect.Effect<GitSnapshot, LabServantRefusal>;
    readonly headOf: (path: string) => Effect.Effect<string, GitError>;
    readonly currentBranch: (path: string) => Effect.Effect<string | null, GitError>;
    /** Files changed between two commits. */
    readonly changedBetween: (
      path: string,
      from: string,
      to: string,
    ) => Effect.Effect<ReadonlyArray<string>, GitError>;
    /** Restores composer-generated vendor files that differ from HEAD; returns them. */
    readonly restoreGenerated: (path: string) => Effect.Effect<ReadonlyArray<string>, GitError>;
    /** Tracked files with uncommitted changes. */
    readonly trackedChanges: (path: string) => Effect.Effect<ReadonlyArray<string>, GitError>;
    readonly commits: (
      path: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<LabServantCommit>, GitError>;
    readonly changes: (
      path: string,
    ) => Effect.Effect<ReadonlyArray<LabServantFileChange>, GitError>;
    /** Remote branches, newest first, at most 50. */
    readonly branches: (options: {
      readonly search?: string;
      readonly refresh?: boolean;
    }) => Effect.Effect<
      { readonly branches: ReadonlyArray<LabServantBranch>; readonly fetchedAt: string | null },
      GitError
    >;
    /** Clones the source checkout into `target` on `branch` for a new environment. */
    readonly clone: (input: {
      readonly source: string;
      readonly target: string;
      readonly branch: string;
      readonly log: (line: string) => Effect.Effect<void>;
    }) => Effect.Effect<void, GitError>;
    readonly fetch: (path: string) => Effect.Effect<string, GitError>;
    readonly pull: (path: string) => Effect.Effect<string, GitError>;
    /** Merges master; a conflict is aborted and refused. */
    readonly mergeMaster: (path: string) => Effect.Effect<string, GitError>;
    readonly switchBranch: (
      path: string,
      branch: string,
      options?: { readonly create?: boolean; readonly from?: string },
    ) => Effect.Effect<void, GitError>;
    readonly checkoutDetached: (path: string, commit: string) => Effect.Effect<void, GitError>;
    readonly checkoutMaster: (path: string) => Effect.Effect<void, GitError>;
    readonly migrationsDiffer: (
      path: string,
      from: string,
      to: string,
    ) => Effect.Effect<boolean, GitError>;
  }
>()("t3/labservant/LabServantGit") {}

// T2 replaces this stub.
export const layer = Layer.succeed(
  LabServantGit,
  LabServantGit.of({
    inspect: Effect.fn("LabServantGit.inspect")(function* (_path: string) {
      return yield* Effect.succeed({
        branch: null,
        head: "",
        changedFiles: 0,
        ahead: null,
        behind: null,
      });
    }),
    snapshot: notImplementedFn,
    headOf: notImplementedFn,
    currentBranch: notImplementedFn,
    changedBetween: notImplementedFn,
    restoreGenerated: notImplementedFn,
    trackedChanges: notImplementedFn,
    commits: notImplementedFn,
    changes: notImplementedFn,
    branches: notImplementedFn,
    clone: notImplementedFn,
    fetch: notImplementedFn,
    pull: notImplementedFn,
    mergeMaster: notImplementedFn,
    switchBranch: notImplementedFn,
    checkoutDetached: notImplementedFn,
    checkoutMaster: notImplementedFn,
    migrationsDiffer: notImplementedFn,
  }),
);
