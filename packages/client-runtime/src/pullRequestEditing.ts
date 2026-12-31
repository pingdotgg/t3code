import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestComment,
  PullRequestDetail,
  PullRequestReviewThread,
} from "@t3tools/contracts/pullRequest";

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

/** A description edit kept while its editor is away: the body it opened from and the typed text. */
export interface UnsavedDescriptionEdit {
  readonly body: string;
  readonly text: string;
}

// Session-only, written on each change and read when an editor mounts; nothing subscribes.
// Grouped by environment so removing one drops its edits without a walk.
const unsavedDescriptionEdits = new Map<EnvironmentId, Map<string, UnsavedDescriptionEdit>>();

/** `pullRequest` is whatever names it within the environment: its URL, or a route's key. */
export function keepUnsavedDescriptionEdit(
  environmentId: EnvironmentId,
  pullRequest: string,
  edit: UnsavedDescriptionEdit | null,
): void {
  const edits = unsavedDescriptionEdits.get(environmentId);
  if (edit === null) edits?.delete(pullRequest);
  else if (edits) edits.set(pullRequest, edit);
  else unsavedDescriptionEdits.set(environmentId, new Map([[pullRequest, edit]]));
}

/** Only typed changes come back, so an untouched editor reopens from the host's current copy. */
export function unsavedDescriptionEdit(
  environmentId: EnvironmentId,
  pullRequest: string,
): UnsavedDescriptionEdit | null {
  const edits = unsavedDescriptionEdits.get(environmentId);
  const edit = edits?.get(pullRequest);
  if (edit === undefined) return null;
  if (edit.text !== edit.body) return edit;
  // Typing does not compare, so text typed back to the original is dropped here instead.
  edits?.delete(pullRequest);
  return null;
}

/** The store key for clients whose editor is a route that may open before the detail has loaded. */
export function unsavedDescriptionEditKey(route: {
  readonly host?: string | undefined;
  readonly repository: string;
  readonly number: number;
}): string {
  return `${route.host ?? ""}/${route.repository}#${route.number}`;
}

/**
 * A sheet its user closed discards the edit, as it always has. Any other removal, such as a
 * thread link replacing the stack, keeps it.
 */
export function closesDescriptionEditor(navigationActionType: string): boolean {
  return navigationActionType === "POP" || navigationActionType === "GO_BACK";
}

export function clearUnsavedDescriptionEdits(environmentId: EnvironmentId): void {
  unsavedDescriptionEdits.delete(environmentId);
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

export function isPullRequestEditValueValid(
  field: "title" | "body" | "comment",
  value: string,
): boolean {
  return field === "body" || value.trim().length > 0;
}

export function canResolvePullRequestThread(
  detail: Pick<PullRequestDetail, "viewerPermissions">,
  thread: Pick<PullRequestReviewThread, "canResolve">,
): boolean {
  return detail.viewerPermissions.resolve && thread.canResolve !== false;
}
