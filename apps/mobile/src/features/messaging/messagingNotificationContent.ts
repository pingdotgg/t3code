import {
  displayName,
  messagingNotificationPreview,
  parseConversationKey,
  type MessagingAttachmentSummary,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import type { TeamRelayChatMessage, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { msg, type Msg } from "gt-react-native";

const ATTACHMENT_LINES = {
  image: msg("Sent an image"),
  video: msg("Sent a video"),
  audio: msg("Sent an audio file"),
  file: msg("Sent a file"),
  files: msg("Sent files"),
} satisfies Record<MessagingAttachmentSummary, string | Msg>;

/** Builds notification title and body for an incoming message; confidential DMs stay generic. */
export function buildMessagingNotificationContent(input: {
  readonly overview: TeamRelayChatOverview;
  readonly conversationKey: string;
  readonly message: TeamRelayChatMessage;
  readonly resolve: (text: string | Msg) => string;
}): { readonly title: string; readonly body: string } {
  const { overview, conversationKey, message, resolve } = input;
  const sender = displayName(message.author, overview.people);
  const conversation = parseConversationKey(conversationKey);
  const channel =
    conversation?._tag === "group"
      ? overview.channels.find((candidate) => candidate.groupId === conversation.groupId)
      : undefined;
  const where =
    channel !== undefined && (channel.kind === "public" || channel.kind === "private")
      ? ` · #${channel.name}`
      : channel?.kind === "t3_thread"
        ? ` · ${channel.name}`
        : "";
  const title = `${sender}${where}`;
  // Confidential DMs are end-to-end encrypted; keep their text out of OS notification logs.
  if (conversation?._tag === "confidential") {
    return { title, body: resolve(msg("New end-to-end encrypted message")) };
  }
  const preview = messagingNotificationPreview(message);
  return {
    title,
    body: preview._tag === "text" ? preview.text : resolve(ATTACHMENT_LINES[preview.summary]),
  };
}
