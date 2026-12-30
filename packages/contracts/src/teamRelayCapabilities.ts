import * as Schema from "effect/Schema";

import type { TeamRelayChannelKind } from "./teamRelay.ts";
import type { TeamRelayConversation } from "./teamRelayChat.ts";

/**
 * What a conversation allows, by privacy class. Confidential DMs are end-to-end encrypted
 * (NIP-17): the relay sees only wraps, so anything that would hand plaintext to a third
 * party is off. The server enforces this; clients use it to hide controls and explain why.
 */
export const TeamRelayConversationClass = Schema.Literals([
  "channel",
  "standard_dm",
  "confidential_dm",
]);
export type TeamRelayConversationClass = typeof TeamRelayConversationClass.Type;

export const TeamRelayConversationCapabilities = Schema.Struct({
  /** Seats including this person; null has no cap. */
  minPeople: Schema.Int,
  maxPeople: Schema.NullOr(Schema.Int),
  botsAllowed: Schema.Boolean,
  /** The relay can read it, so compliance search, holds and export cover its content. */
  eDiscovery: Schema.Boolean,
  /** Files go to group-scoped Blossom storage, or to recipient-authorized encrypted blobs. */
  attachmentStorage: Schema.Literals(["group_blob", "recipient_encrypted_blob"]),
  forwarding: Schema.Boolean,
  cloudSpeech: Schema.Boolean,
  linkPreviews: Schema.Boolean,
  /** A model provider may be sent the conversation to summarize it for one reader. */
  summaries: Schema.Boolean,
  scheduledSend: Schema.Boolean,
  botHandoff: Schema.Boolean,
  /** Drafts sync through the person's private state, or stay on this device. */
  drafts: Schema.Literals(["synced", "local_only"]),
  /** What a push or OS notification may show at most. */
  notificationPreview: Schema.Literals(["configurable", "generic_only"]),
  inlineNotificationReply: Schema.Boolean,
  /** Huddle signaling: in the group (kind 20010) or wrapped 1:1 (NIP-17). */
  huddleSignaling: Schema.Literals(["group", "private_wrapped"]),
});
export type TeamRelayConversationCapabilities = typeof TeamRelayConversationCapabilities.Type;

const SHARED: TeamRelayConversationCapabilities = {
  minPeople: 1,
  maxPeople: null,
  botsAllowed: true,
  eDiscovery: true,
  attachmentStorage: "group_blob",
  forwarding: true,
  cloudSpeech: true,
  linkPreviews: true,
  summaries: true,
  scheduledSend: true,
  botHandoff: true,
  drafts: "synced",
  notificationPreview: "configurable",
  inlineNotificationReply: true,
  huddleSignaling: "group",
};

export const TEAM_RELAY_CONVERSATION_CAPABILITIES: Record<
  TeamRelayConversationClass,
  TeamRelayConversationCapabilities
> = {
  channel: SHARED,
  /** 2–9 people; bots join only when the DM is created. */
  standard_dm: { ...SHARED, minPeople: 2, maxPeople: 9 },
  confidential_dm: {
    minPeople: 2,
    maxPeople: 2,
    botsAllowed: false,
    eDiscovery: false,
    attachmentStorage: "recipient_encrypted_blob",
    forwarding: false,
    cloudSpeech: false,
    linkPreviews: false,
    summaries: false,
    scheduledSend: false,
    botHandoff: false,
    drafts: "local_only",
    notificationPreview: "generic_only",
    inlineNotificationReply: false,
    huddleSignaling: "private_wrapped",
  },
};

/** A conversation's class; a group needs its channel kind (shared threads count as channels). */
export const teamRelayConversationClass = (
  conversation: TeamRelayConversation,
  kind: TeamRelayChannelKind | null,
): TeamRelayConversationClass =>
  conversation._tag === "confidential"
    ? "confidential_dm"
    : kind === "dm"
      ? "standard_dm"
      : "channel";
