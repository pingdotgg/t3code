import type {
  LanGroupCommand,
  LanGroupCommandResult,
  LanGroupEmptyResult,
  LanGroupError,
  LanGroupEvent,
  LanGroupId,
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupPersonalAiDecideInput,
  LanGroupPersonalAiSettings,
  LanGroupPersonalAiState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

/** The AI line (`../ai/`) implements these three services. */

export type LanGroupJobCommand = Extract<
  LanGroupCommand,
  { readonly type: "job.decide" | "job.report" }
>;

export type LanGroupJobEvent = Extract<
  LanGroupEvent,
  { readonly type: "job.offered" | "job.withdrawn" }
>;

export class LanGroupJobs extends Context.Service<
  LanGroupJobs,
  {
    /**
     * Host: offers every ready AI task of the group that has no offer for its round yet. Safe to
     * call any number of times; the host line calls it after each command and on start.
     */
    readonly offerReady: (groupId: LanGroupId) => Effect.Effect<void, LanGroupError>;
    /**
     * Host: offers that member's AI its current-round jobs again that it has not answered yet,
     * for when its machine reconnects after missing events. A repeated offer is a no-op there.
     */
    readonly resendPending: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
    ) => Effect.Effect<void, LanGroupError>;
    /** Host: job.decide and job.report from the member whose machine runs the AI. */
    readonly handleCommand: (
      caller: { readonly groupId: LanGroupId; readonly memberId: LanGroupMemberId },
      command: LanGroupJobCommand,
    ) => Effect.Effect<LanGroupCommandResult, LanGroupError>;
    /**
     * Any machine running an AI: a job event for it, from the member link (joined groups) or
     * from the bus (the group AI, on the host). Records it before doing anything, so a repeated
     * offer never starts the work twice.
     */
    readonly receive: (groupId: LanGroupId, event: LanGroupJobEvent) => Effect.Effect<void>;
  }
>()("t3/lanGroup/ports/LanGroupAi/LanGroupJobs") {}

export class LanGroupAiChat extends Context.Service<
  LanGroupAiChat,
  {
    /**
     * Host: a person's message was posted. Answers what it asks of the group AI (a reply, or a
     * task draft) and turns "@某人的AI ..." into a task. Never called for AI or system messages.
     */
    readonly onHumanMessage: (groupId: LanGroupId, message: LanGroupMessage) => Effect.Effect<void>;
  }
>()("t3/lanGroup/ports/LanGroupAi/LanGroupAiChat") {}

export class LanGroupPersonalAi extends Context.Service<
  LanGroupPersonalAi,
  {
    readonly subscribe: () => Stream.Stream<LanGroupPersonalAiState, LanGroupError>;
    readonly update: (
      settings: LanGroupPersonalAiSettings,
    ) => Effect.Effect<LanGroupPersonalAiState, LanGroupError>;
    readonly decide: (
      input: LanGroupPersonalAiDecideInput,
    ) => Effect.Effect<LanGroupEmptyResult, LanGroupError>;
    /** Whether this machine offers its AI to groups, for the join request and ai.presence. */
    readonly offered: () => Effect.Effect<boolean>;
  }
>()("t3/lanGroup/ports/LanGroupAi/LanGroupPersonalAi") {}
