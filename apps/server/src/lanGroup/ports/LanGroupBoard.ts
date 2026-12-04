import type {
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
      | "review.return";
  }
>;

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
      },
    ) => Effect.Effect<LanGroupTask, LanGroupError>;
    readonly getTask: (
      groupId: LanGroupId,
      taskId: LanGroupTaskId,
    ) => Effect.Effect<LanGroupTask, LanGroupError>;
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
