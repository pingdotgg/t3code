import type {
  PullRequestComment,
  PullRequestDetail,
  PullRequestReviewThread,
} from "@t3tools/contracts";

type EditingSubject = Pick<
  PullRequestDetail,
  "author" | "capabilities" | "viewer" | "viewerPermissions"
>;

function sameLogin(one: string | null | undefined, other: string | null | undefined): boolean {
  if (one == null || other == null) return false;
  return one.trim().toLowerCase() === other.trim().toLowerCase();
}

export function canEditPullRequestChangeRequest(detail: EditingSubject): boolean {
  if (detail.capabilities.edit?.changeRequest !== true) return false;
  if (detail.viewerPermissions.editChangeRequest !== undefined) {
    return detail.viewerPermissions.editChangeRequest;
  }
  return (
    sameLogin(detail.viewer, detail.author?.login) ||
    detail.viewerPermissions.actions.includes("merge")
  );
}

export function canEditPullRequestMaintainerEdits(
  detail: Pick<
    PullRequestDetail,
    "state" | "capabilities" | "viewerPermissions" | "maintainerCanModify"
  >,
): boolean {
  return (
    detail.state === "open" &&
    detail.capabilities.edit?.maintainerEdits === true &&
    detail.viewerPermissions.maintainerEdits === true &&
    detail.maintainerCanModify !== undefined
  );
}

export interface MaintainerEditsChoice {
  readonly key: string;
  readonly observedAt: number | undefined;
  readonly value: boolean;
}

/**
 * A saved choice ends at the first host reading delivered after the save. Readers refresh once it
 * succeeds, which drops reads still in flight, so that reading started after the write.
 */
export function maintainerEditsChoiceInForce<
  Choice extends { readonly key: string; readonly observedAt: number | undefined },
>(
  choice: Choice | null,
  key: string,
  observedAt: number | undefined,
  saving: boolean,
): Choice | null {
  if (choice === null || choice.key !== key) return null;
  if (saving) return choice.observedAt === observedAt ? choice : { ...choice, observedAt };
  return observedAt !== undefined && choice.observedAt === observedAt ? choice : null;
}

/** A description written from this client, shown in place of the host's copy. */
export interface DescriptionDraft {
  readonly key: string;
  readonly observedAt: number | undefined;
  /** Null once the last save failed: until a host reading, nobody knows which saves landed. */
  readonly body: string | null;
  /** Saves still running. The host applies them in order, so the last one is `body`. */
  readonly saves: number;
}

/** Same lifetime as a maintainer edits choice: until the first host reading after the saves. */
export function descriptionDraftInForce(
  draft: DescriptionDraft | null,
  key: string,
  observedAt: number | undefined,
): DescriptionDraft | null {
  return maintainerEditsChoiceInForce(draft, key, observedAt, (draft?.saves ?? 0) > 0);
}

export function startDescriptionSave(
  draft: DescriptionDraft | null,
  detail: { readonly url: string; readonly observedAt?: number | undefined },
  body: string,
): DescriptionDraft {
  const saves = draft?.key === detail.url ? draft.saves : 0;
  return { key: detail.url, observedAt: detail.observedAt, body, saves: saves + 1 };
}

/** Each save writes the whole body, so a failure only loses `body` when no later save is running. */
export function settleDescriptionSave(
  draft: DescriptionDraft | null,
  key: string,
  saved: boolean,
): DescriptionDraft | null {
  if (draft === null || draft.key !== key || draft.saves === 0) return draft;
  const saves = draft.saves - 1;
  return { ...draft, saves, body: saved || saves > 0 ? draft.body : null };
}

/** An unsaved title or description, and the host's text it started from. */
export interface PullRequestEdit {
  readonly base: string;
  readonly text: string;
  /** Read back from an earlier view, so the host's text may have changed unseen. */
  readonly restored: boolean;
}

/** Copies read when an editor opens. The open editor owns its text; a restart loses them. */
export const unsavedPullRequestEdits = new Map<string, Pick<PullRequestEdit, "base" | "text">>();

export function pullRequestEditKey(
  environmentId: string,
  url: string,
  field: "title" | "body",
): string {
  return `${environmentId}:${url}:${field}`;
}

export function restorePullRequestEdit(key: string, current: string): PullRequestEdit | null {
  const copy = unsavedPullRequestEdits.get(key);
  if (copy && copy.text !== current) return { ...copy, restored: true };
  unsavedPullRequestEdits.delete(key);
  return null;
}

/** The host's text changed while the edit waited, so the editor shows both. */
export function pullRequestEditOutdated(edit: PullRequestEdit | null, current: string): boolean {
  return edit !== null && edit.restored && edit.base !== current;
}

export function keepPullRequestEdit(key: string, edit: PullRequestEdit, current: string): void {
  const { base, text } = edit;
  // A text box turns the CRLF that descriptions written on GitHub often have into LF.
  const unchanged = text === base || text === base.replaceAll("\r\n", "\n");
  // Beside newer host text, going back to the start is an edit too.
  if (unchanged && !pullRequestEditOutdated(edit, current)) unsavedPullRequestEdits.delete(key);
  else unsavedPullRequestEdits.set(key, { base, text });
}

/** A copy with other text than this editor's came from another view, and stays. */
export function dropPullRequestEdit(key: string, text: string): void {
  if (unsavedPullRequestEdits.get(key)?.text === text) unsavedPullRequestEdits.delete(key);
}

export function clearPullRequestEditsEnvironment(environmentId: string): void {
  for (const key of unsavedPullRequestEdits.keys()) {
    if (key.startsWith(`${environmentId}:`)) unsavedPullRequestEdits.delete(key);
  }
}

/** Hosts do not support rewriting review summaries through comment mutations. */
export function canEditPullRequestComment(
  detail: EditingSubject,
  comment: Pick<PullRequestComment, "author" | "canEdit" | "kind">,
): boolean {
  if (detail.capabilities.edit?.comment !== true) return false;
  if (comment.kind !== "issue-comment" && comment.kind !== "review-comment") return false;
  if (comment.canEdit !== undefined) return comment.canEdit;
  return sameLogin(detail.viewer, comment.author?.login);
}

export function canResolvePullRequestThread(
  detail: Pick<PullRequestDetail, "viewerPermissions">,
  thread: Pick<PullRequestReviewThread, "canResolve">,
): boolean {
  return detail.viewerPermissions.resolve && thread.canResolve !== false;
}
