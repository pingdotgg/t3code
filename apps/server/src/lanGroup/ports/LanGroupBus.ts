import type {
  LanGroupAttachment,
  LanGroupAttachmentId,
  LanGroupMentionSpan,
  LanGroupActor,
  LanGroupError,
  LanGroupEvent,
  LanGroupId,
  LanGroupInfo,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupMention,
  LanGroupMessage,
  LanGroupMessageCard,
  LanGroupMessageId,
  ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * The store and event log of the groups this machine hosts. Implemented by the host line
 * (`../host/`); the board and AI lines call it to publish what they change. Each line may add
 * methods to the port it implements, never to another line's port.
 */
export interface LanGroupPostMessageInput {
  readonly author: LanGroupActor;
  readonly text: string;
  readonly mentions?: ReadonlyArray<LanGroupMention>;
  readonly replyTo?: LanGroupMessageId | null;
  readonly card?: LanGroupMessageCard | null;
  readonly attachments?: ReadonlyArray<LanGroupAttachment>;
  readonly mentionSpans?: ReadonlyArray<LanGroupMentionSpan>;
}

/** A stored file and its bytes. */
export interface LanGroupAttachmentData {
  readonly attachment: LanGroupAttachment;
  readonly data: Uint8Array;
}

export class LanGroupBus extends Context.Service<
  LanGroupBus,
  {
    readonly isHosted: (groupId: LanGroupId) => Effect.Effect<boolean>;
    readonly getGroup: (groupId: LanGroupId) => Effect.Effect<LanGroupInfo, LanGroupError>;
    /** The host project the group AI works in; null until the owner picks one. */
    readonly getGroupAiProjectId: (
      groupId: LanGroupId,
    ) => Effect.Effect<ProjectId | null, LanGroupError>;
    readonly listMembers: (
      groupId: LanGroupId,
    ) => Effect.Effect<ReadonlyArray<LanGroupMember>, LanGroupError>;
    /** The member this machine is in a group it hosts (the owner). */
    readonly ownerMemberId: (groupId: LanGroupId) => Effect.Effect<LanGroupMemberId, LanGroupError>;
    /**
     * Appends an event to the group's log and delivers it; returns its sequence. `to` delivers
     * it to one member only (read.updated, job.offered, job.withdrawn, you.removed).
     */
    readonly publish: (
      groupId: LanGroupId,
      event: LanGroupEvent,
      options?: { readonly to?: LanGroupMemberId },
    ) => Effect.Effect<number, LanGroupError>;
    /** Writes a message and publishes it. */
    readonly postMessage: (
      groupId: LanGroupId,
      input: LanGroupPostMessageInput,
    ) => Effect.Effect<LanGroupMessage, LanGroupError>;
    /** The message showing this card, if one was posted. */
    readonly findMessageByCard: (
      groupId: LanGroupId,
      card: LanGroupMessageCard,
    ) => Effect.Effect<LanGroupMessage | null, LanGroupError>;
    readonly getMessage: (
      groupId: LanGroupId,
      messageId: LanGroupMessageId,
    ) => Effect.Effect<LanGroupMessage | null, LanGroupError>;
    /** All the group's messages up to `uptoSeq`, oldest first (the group AI reads its history). */
    readonly readMessages: (
      groupId: LanGroupId,
      uptoSeq: number,
    ) => Effect.Effect<ReadonlyArray<LanGroupMessage>, LanGroupError>;
    readonly readAttachment: (
      groupId: LanGroupId,
      attachmentId: LanGroupAttachmentId,
    ) => Effect.Effect<LanGroupAttachmentData, LanGroupError>;
  }
>()("t3/lanGroup/ports/LanGroupBus") {}
