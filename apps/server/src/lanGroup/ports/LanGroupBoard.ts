import type {
  LanGroupAttachment,
  LanGroupTaskOrigin,
  LanGroupWorkPlan,
  LanGroupCommand,
  LanGroupCommandResult,
  LanGroupDraft,
  LanGroupDraftTask,
  LanGroupError,
  LanGroupId,
  LanGroupMemberId,
  LanGroupMessageId,
  LanGroupAssignee,
  LanGroupTask,
  LanGroupTaskChange,
  LanGroupTaskId,
  LanGroupTaskProgress,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * The group board on the host: drafts, tasks, dependencies, reviews. Implemented by the board
 * line (`../board/`). It publishes `task.upserted` and `draft.upserted` through LanGroupBus.
 */
export type LanGroupBoardCommand = Extract<
  LanGroupCommand,
  {
    readonly type:
      | "draft.confirm"
      | "draft.discard"
      | "task.complete"
      | "review.pass"
      | "review.return"
      | "task.create"
      | "task.assignToMyAi"
      | "task.handToAi"
      | "task.retry"
      | "task.remove"
      | "job.delegate";
  }
>;

/** What a new task starts with besides its title and assignee. */
export interface LanGroupNewTaskExtras {
  readonly attachments?: ReadonlyArray<LanGroupAttachment>;
  readonly origin?: LanGroupTaskOrigin | null;
  readonly waitsOn?: ReadonlyArray<LanGroupTaskId>;
}

export interface LanGroupBoardCaller {
  readonly groupId: LanGroupId;
  readonly memberId: LanGroupMemberId;
  readonly isOwner: boolean;
}

export class LanGroupBoard extends Context.Service<
  LanGroupBoard,
  {
    readonly snapshot: (groupId: LanGroupId) => Effect.Effect<
      {
        readonly tasks: ReadonlyArray<LanGroupTask>;
        readonly drafts: ReadonlyArray<LanGroupDraft>;
      },
      LanGroupError
    >;
    readonly handleCommand: (
      caller: LanGroupBoardCaller,
      command: LanGroupBoardCommand,
    ) => Effect.Effect<LanGroupCommandResult, LanGroupError>;
    /**
     * Its requester or the group owner changes or deletes a task (`task.update`, `task.delete`,
     * or an AI's proposal they agreed to). `job` is what the AI line knows of the current round's
     * offer: an accepted one counts as started; an open one is replaced by the next round, which
     * the AI line offers again with the new content. Returns the task as it is now.
     */
    readonly changeTask: (
      caller: LanGroupBoardCaller,
      taskId: LanGroupTaskId,
      change: LanGroupTaskChange,
      job: { readonly offered: boolean; readonly accepted: boolean },
    ) => Effect.Effect<LanGroupTask, LanGroupError>;
    /** The group AI's plan, shown as a draft card until the owner confirms it. */
    readonly createDraft: (
      groupId: LanGroupId,
      input: {
        readonly title: string;
        readonly requestedBy: LanGroupMemberId;
        readonly sourceMessageId: LanGroupMessageId | null;
        readonly tasks: ReadonlyArray<LanGroupDraftTask>;
      },
    ) => Effect.Effect<LanGroupDraft, LanGroupError>;
    /** A single task straight onto the board, for "@某人的AI do this". */
    readonly createTask: (
      groupId: LanGroupId,
      input: {
        readonly title: string;
        readonly details: string;
        readonly acceptanceCriteria: ReadonlyArray<string>;
        readonly assignee: LanGroupAssignee;
        readonly requestedBy: LanGroupMemberId;
        readonly sourceMessageId: LanGroupMessageId | null;
      } & LanGroupNewTaskExtras,
    ) => Effect.Effect<LanGroupTask, LanGroupError>;
    /**
     * The steps of a message's work plan onto the board in one transaction: in order, each step
     * waits on the one before; at once, none waits. Returns the tasks in step order.
     */
    readonly createWorkPlan: (
      groupId: LanGroupId,
      input: {
        readonly plan: LanGroupWorkPlan;
        readonly requestedBy: LanGroupMemberId;
        readonly sourceMessageId: LanGroupMessageId;
        readonly attachments: ReadonlyArray<LanGroupAttachment>;
      },
    ) => Effect.Effect<ReadonlyArray<LanGroupTask>, LanGroupError>;
    readonly getTask: (
      groupId: LanGroupId,
      taskId: LanGroupTaskId,
    ) => Effect.Effect<LanGroupTask, LanGroupError>;
    /**
     * Who asked for the task's current round when that is not its requester: the reviewer who
     * sent it back, the person who retried it, or the assignee who handed it to their own AI.
     * Null for a first round, and for a round sent back before the board kept this.
     */
    readonly roundRequester: (
      groupId: LanGroupId,
      taskId: LanGroupTaskId,
    ) => Effect.Effect<LanGroupMemberId | null, LanGroupError>;
    /** AI tasks in todo whose waits are all done; the AI line offers each round once. */
    readonly readyAiTasks: (
      groupId: LanGroupId,
    ) => Effect.Effect<ReadonlyArray<LanGroupTask>, LanGroupError>;
    /**
     * Records what the AI reported for the task's current round and moves its column; a report
     * for an older round is ignored. Returns the task as it is now.
     */
    readonly applyProgress: (
      groupId: LanGroupId,
      taskId: LanGroupTaskId,
      progress: LanGroupTaskProgress,
    ) => Effect.Effect<LanGroupTask, LanGroupError>;
  }
>()("t3/lanGroup/ports/LanGroupBoard") {}
