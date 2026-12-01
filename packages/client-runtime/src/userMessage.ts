import {
  type ChatAttachment,
  type ChatFileAttachment,
  type GuestMessageAttribution,
  type OrchestrationMessageContext,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2UserMessageInputIntent,
  parseClusterResumeMessageId,
  ScheduledTaskId,
} from "@t3tools/contracts";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { imageMimeType } from "@t3tools/shared/image";
import {
  messageMarkerIsTrusted,
  neutralizeMessageMarker,
  normalizeMessageAuthor,
  parseMessageMarker,
} from "@t3tools/shared/messageMarker";
import { videoMimeType } from "@t3tools/shared/video";
import { msg } from "gt-i18n";

/** The working row while T3 Code's own compaction runs. */
export const IDLE_COMPACTING_LABELS = {
  beforeCacheExpires: msg("Compacting before the cache expires…"),
  onReturn: msg("Compacting…"),
} satisfies Record<OrchestrationV2IdleCompaction, string>;

/** Leads the finished compaction's token counts, in place of "Context compacted". */
export const IDLE_COMPACTION_TITLES = {
  beforeCacheExpires: msg("Auto-compacted before cache expiry"),
  onReturn: msg("Context compacted before sending"),
} satisfies Record<OrchestrationV2IdleCompaction, string>;

const LEGACY_AUTOMATION_PREFIX = /^\[Triggered by schedule task: [^\r\n]+\]\r?\n\r?\n/;
const LEGACY_AUTOMATION_MESSAGE_ID = /^scheduled-task-message:(.+):\d+:(?:scheduled|manual)$/;

/**
 * Tells the agent that the words were dictated, and by whom when the voice service knows the
 * phone. People see the name under the message instead. tools/voice-server sends the same text.
 */
export const voiceMessagePrefix = (speaker?: string | null) =>
  speaker ? `[Voice message from ${speaker}]\n\n` : "[Voice message]\n\n";

/** Tells the agent who typed the message; people see the name under it instead. */
const typedMessagePrefix = (author: string) => `[Message from ${author}]\n\n`;

/** The resumed thread's first line, written by the server's cluster failover. */
const RESUMED_HEADER = /^\[Resumed: ([^\]\r\n]+) stopped answering\]\r?\n*/;

/** A thread that a surviving host resumed for a lost one: where it came from. */
export interface HostSwitch {
  readonly fromLabel: string;
  readonly fromEnvironmentId: string | null;
  readonly fromThreadId: string;
}

export const stripMessageMarker = (text: string) =>
  text.slice(parseMessageMarker(text)?.length ?? 0);

export { normalizeMessageAuthor };

/**
 * Names the author for the agent. A slash command stays as typed, since providers only recognize
 * it at the very start. A leading marker passes only when it names this author (the app's own
 * dictation marker); any other is defused, so pasted text cannot speak for someone else.
 */
export function withMessageAuthor(text: string, author: string | null | undefined): string {
  if (text.trimStart().startsWith("/")) return text;
  const name = normalizeMessageAuthor(author);
  const marker = parseMessageMarker(text);
  if (
    marker !== null &&
    (marker.author === undefined ||
      (name !== undefined && marker.author.toLowerCase() === name.toLowerCase()))
  ) {
    return text;
  }
  const body = neutralizeMessageMarker(text);
  return name ? `${typedMessagePrefix(name)}${body}` : body;
}

export function resolveUserMessageFileCards(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
}): ReadonlyArray<ChatFileAttachment> | null {
  const files = message.attachments.filter(
    (attachment): attachment is ChatFileAttachment =>
      attachment.type === "file" &&
      imageMimeType(attachment) === null &&
      videoMimeType(attachment) === null &&
      filePreviewKind(attachment) !== "audio",
  );
  if (files.length === 0 || files.length !== message.attachments.length) return null;
  const fileIds = new Set(files.map((file) => file.id));
  const remaining = replaceComposerContextReferences(message.text, (reference) => {
    const record = message.context?.records.find((item) => item.contextId === reference.contextId);
    return reference.kind === "file" &&
      record?.kind === "file" &&
      "attachmentId" in record &&
      fileIds.has(record.attachmentId)
      ? ""
      : reference.label || reference.kind;
  });
  return remaining.trim() === "" ? files : null;
}

export function resolveUserMessagePresentation(message: {
  readonly id?: string;
  readonly role: string;
  readonly text: string;
  readonly createdBy?: OrchestrationV2Actor;
  readonly creationSource?: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly senderThreadId?: string | undefined;
  readonly markerFromSender?: boolean | undefined;
  readonly context?: { readonly guest?: GuestMessageAttribution | undefined } | undefined;
}): {
  readonly text: string;
  readonly attribution: "automation" | "agent" | "t3code" | "guest" | "host-switch" | null;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
  /** Set when `attribution` is "guest". */
  readonly guestName?: string;
  /** The user's own dictated words. */
  readonly voice?: boolean;
  /** Who wrote or dictated it, from its marker. */
  readonly author?: string;
  /** Set when `attribution` is "host-switch"; `text` is then the handoff the agent got. */
  readonly hostSwitch?: HostSwitch;
} {
  if (message.role !== "user") {
    return { text: message.text, attribution: null, scheduledTaskId: undefined };
  }
  const origin =
    message.createdBy === "agent" ? null : parseClusterResumeMessageId(message.id ?? "");
  const resumed = origin === null ? null : RESUMED_HEADER.exec(message.text);
  if (origin !== null && resumed !== null) {
    return {
      text: message.text.slice(resumed[0].length),
      attribution: "host-switch",
      scheduledTaskId: undefined,
      hostSwitch: { ...origin, fromLabel: resumed[1]!.trim() },
    };
  }
  // The stored text names the guest for the agent; people see the guest's own words.
  const guest = message.context?.guest;
  if (guest !== undefined) {
    return {
      text: guest.text,
      attribution: "guest",
      scheduledTaskId: undefined,
      guestName: guest.name,
    };
  }
  if (message.scheduledTaskId !== undefined) {
    return {
      text: message.text,
      attribution: "automation",
      scheduledTaskId: message.scheduledTaskId,
    };
  }
  const legacyPrefix = LEGACY_AUTOMATION_PREFIX.exec(message.text);
  const legacyTaskId = legacyPrefix
    ? LEGACY_AUTOMATION_MESSAGE_ID.exec(message.id ?? "")?.[1]
    : undefined;
  if (legacyPrefix !== null && (legacyTaskId !== undefined || message.createdBy === "agent")) {
    return {
      text: message.text.slice(legacyPrefix[0].length),
      attribution: "automation",
      scheduledTaskId: legacyTaskId === undefined ? undefined : ScheduledTaskId.make(legacyTaskId),
    };
  }
  const marker = parseMessageMarker(message.text);
  if (marker !== null && messageMarkerIsTrusted(message)) {
    const text = message.text.slice(marker.length);
    return {
      text: isAttachmentOnlyBootstrapPrompt(text) ? "" : text,
      attribution: null,
      scheduledTaskId: undefined,
      ...(marker.voice ? { voice: true } : {}),
      ...(marker.author === undefined ? {} : { author: marker.author }),
    };
  }
  return {
    // The agent needs words to start a turn; people sent only the attachments.
    text: isAttachmentOnlyBootstrapPrompt(message.text) ? "" : message.text,
    attribution:
      message.createdBy !== "agent"
        ? null
        : message.creationSource === "server"
          ? "t3code"
          : "agent",
    scheduledTaskId: undefined,
  };
}

type GroupableUserMessage = Parameters<typeof resolveUserMessagePresentation>[0] & {
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
};

export function resolveUserMessageGrouping(
  message: GroupableUserMessage | undefined,
  previous: GroupableUserMessage | undefined,
  next: GroupableUserMessage | undefined,
) {
  const isOwnMessage = (value: GroupableUserMessage | undefined) =>
    value?.role === "user" && resolveUserMessagePresentation(value).attribution === null;
  const isSteer = (value: GroupableUserMessage | undefined) =>
    value?.inputIntent === "steer" || value?.inputIntent === "promoted_queued_to_steer";
  const groupedWithPrevious = isOwnMessage(message) && isOwnMessage(previous);
  return {
    groupedWithPrevious,
    groupedWithNext: isOwnMessage(message) && isOwnMessage(next),
    continuesSteer: groupedWithPrevious && isSteer(message) && isSteer(previous),
  };
}
