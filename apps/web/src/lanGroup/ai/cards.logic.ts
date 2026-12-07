import type {
  LanGroupAssignee,
  LanGroupChecksState,
  LanGroupDraft,
  LanGroupDraftTask,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupMessageCard,
  LanGroupSnapshot,
  LanGroupTask,
} from "@t3tools/contracts";

/** The steps a progress card shows, in order. */
export const PROGRESS_STEPS = ["started", "pr-opened", "awaiting-review"] as const;
export type ProgressStep = (typeof PROGRESS_STEPS)[number];

export type ProgressCardStatus =
  | "waiting"
  | "waiting-approval"
  | "returned"
  | ProgressStep
  | "declined"
  | "failed"
  | "done";

export interface ProgressCardView {
  readonly status: ProgressCardStatus;
  /** Steps reached, 0 to 3; a done task has them all. */
  readonly stepsReached: number;
  readonly round: number;
  /** Why the reviewer sent the task back, on a later round. */
  readonly returnReason: string | null;
  readonly prUrl: string | null;
  readonly prTitle: string | null;
  readonly checks: LanGroupChecksState;
  readonly summary: string | null;
}

/** A task's one progress card, from its current round's progress. */
export function progressCardView(task: LanGroupTask): ProgressCardView {
  const progress = task.progress?.round === task.round ? task.progress : null;
  const returnReason = task.round > 0 ? task.returnReason : null;
  const status: ProgressCardStatus =
    task.column === "done"
      ? "done"
      : progress === null || progress.stage === "offered"
        ? returnReason === null
          ? "waiting"
          : "returned"
        : progress.stage;
  const stepsReached =
    status === "done" ? PROGRESS_STEPS.length : PROGRESS_STEPS.indexOf(status as ProgressStep) + 1;
  // The pull request of an earlier round is the one the next round updates.
  const pr = task.progress?.prUrl == null ? null : task.progress;
  return {
    status,
    stepsReached,
    round: task.round,
    returnReason,
    prUrl: pr?.prUrl ?? null,
    prTitle: pr?.prTitle ?? null,
    checks: pr?.checks ?? "none",
    summary: progress?.summary ?? null,
  };
}

export type AssigneeName =
  | { readonly kind: "group-ai" }
  | { readonly kind: "member-ai"; readonly name: string | null }
  | { readonly kind: "member"; readonly name: string | null };

export function assigneeName(
  assignee: LanGroupAssignee,
  members: ReadonlyArray<LanGroupMember>,
): AssigneeName {
  if (assignee.type === "group-ai") return { kind: "group-ai" };
  return { kind: assignee.type, name: memberName(members, assignee.memberId) };
}

export function memberName(
  members: ReadonlyArray<LanGroupMember>,
  memberId: LanGroupMemberId,
): string | null {
  return members.find((member) => member.id === memberId)?.name ?? null;
}

export interface DraftRow {
  readonly number: number;
  readonly task: LanGroupDraftTask;
  /** The numbers of the rows it waits for. */
  readonly after: ReadonlyArray<number>;
}

export function draftRows(draft: LanGroupDraft): ReadonlyArray<DraftRow> {
  const numberOf = new Map(draft.tasks.map((task, index) => [task.ref, index + 1]));
  return draft.tasks.map((task, index) => ({
    number: index + 1,
    task,
    after: task.waitsOn.flatMap((ref) => numberOf.get(ref) ?? []),
  }));
}

/** Whether I can confirm or discard the draft: the owner, while it is pending. */
export function canDecideDraft(snapshot: LanGroupSnapshot, draft: LanGroupDraft): boolean {
  return draft.status === "pending" && snapshot.me === snapshot.group.ownerMemberId;
}

/**
 * Who a join or leave line is about. A member who left is no longer in the list, so the line's
 * own text, written by the host when it happened, stands in for it.
 */
export function memberEventLine(
  snapshot: LanGroupSnapshot,
  card: Extract<LanGroupMessageCard, { readonly type: "member-event" }>,
): { readonly name: string } | { readonly text: string } | null {
  const name = memberName(snapshot.members, card.memberId);
  if (name !== null) return { name };
  const text =
    snapshot.messages
      .find(
        (message) =>
          message.card?.type === "member-event" &&
          message.card.memberId === card.memberId &&
          message.card.event === card.event,
      )
      ?.text.trim() ?? "";
  return text === "" ? null : { text };
}
