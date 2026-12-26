import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as UiAtom from "effect/ui/UiAtom";

/** What the commit dialog opens with again after a commit that did not land. */
export const FailedCommit = Schema.Struct({
  message: Schema.String,
  /** The files the dialog left out, by repository-relative path. */
  excluded: Schema.Array(Schema.String),
});
export type FailedCommit = typeof FailedCommit.Type;

const failedCommitAtom = Atom.family((_key: string) =>
  Atom.make<FailedCommit | null>(null).pipe(Atom.keepAlive),
);

/**
 * apps/web GitActionsControl's `failedCommits`: in memory, by environment and folder, so it
 * outlives the git controls, which unmount when a thread in another folder opens. A run ends with
 * the control that issued it, so the commit is kept from its submit until it lands or the dialog
 * is cancelled.
 */
export const FailedCommits = UiAtom.family(failedCommitAtom, {
  name: "FailedCommits",
  schema: Schema.NullOr(FailedCommit),
});

export const failedCommitKey = (environmentId: EnvironmentId, cwd: string) =>
  JSON.stringify([environmentId, cwd]);

/** The commit dialog's opening state; a commit still running keeps its message to itself. */
export const reopenedCommit = (commitInFlight: string | null, failed: FailedCommit | null) =>
  commitInFlight === null && failed !== null
    ? { initialMessage: failed.message, initialExcluded: failed.excluded }
    : { initialMessage: "", initialExcluded: [] };

/** A dialog commit that landed leaves nothing to offer again. */
export const forgetLandedCommit = (
  commitInFlight: string | null,
  failed: FailedCommit | null,
  key: string,
) => (commitInFlight !== null && failed !== null ? [FailedCommits.set(key, null)] : []);
