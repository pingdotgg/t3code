import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  GuestMessageAttribution,
  OrchestrationMessageContext,
  ReviewCommentContextRecord,
} from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2IdleCompaction,
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts/orchestrationV2";
import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { imageMimeType } from "@t3tools/shared/image";
import { isFileQuoteReviewComment } from "@t3tools/shared/reviewCommentFormat";
import { visitMarkdownLines } from "@t3tools/shared/markdownLinks";
import { voiceMessageDuration } from "@t3tools/shared/speech";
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
/** A message that moved here with its thread; see `importedMessageEvents` on the server. */
const MOVED_MESSAGE_ID = /^thread:import:[0-9a-f]+:\d+$/;
const LEGACY_AUTOMATION_MESSAGE_ID = /^scheduled-task-message:(.+):\d+:(?:scheduled|manual)$/;

/** A recording shown as a player already has a visible attachment. Hide its inline file reference. */
export function withoutVoiceReferences(
  text: string,
  context: OrchestrationMessageContext | undefined,
  attachments: readonly { readonly id: string }[],
): string {
  const ids = context?.records.flatMap((record) =>
    record.kind === "file" &&
    "attachmentId" in record &&
    voiceMessageDuration(record) !== null &&
    attachments.some((attachment) => attachment.id === record.attachmentId)
      ? [record.contextId]
      : [],
  );
  if (!ids?.length) return text;
  let result = "";
  let cursor = 0;
  for (const ref of collectComposerContextReferences(text)) {
    if (!ids.includes(ref.contextId)) continue;
    result += text.slice(cursor, ref.start);
    cursor = ref.end;
    if (text[cursor] === " " && (!result || result.endsWith(" "))) cursor++;
    if (cursor === text.length && result.endsWith(" ")) result = result.slice(0, -1);
  }
  return result + text.slice(cursor);
}

// Only a list, heading or quote marker on every line. A marker with text after it is real Markdown.
const BARE_MARKERS = /^(?:(?: {0,3}(?:[-+*]|>+|#{1,6}|\d{1,9}[.)]))?[ \t]*(?:\r?\n|$))+$/;

/** Markdown draws a message like "1." or "#" as an empty block, so its markers are escaped. */
export function withLiteralBareMarkers(text: string): string {
  return BARE_MARKERS.test(text) ? text.replace(/[-+*>#.)]+/g, "\\$&") : text;
}

const BARE_ITEM = /^(.*?)([-+*]|\d{1,9}[.)])[ \t]*\r?$/;
const ITEM_START = /^[ \t>]*(?:[-+*]|\d{1,9}[.)])(?:\s|$)/;
const LINE_PREFIX = /^([ \t>]*)[^ \t>\r]/;

/**
 * The native renderers draw no bullet or number for a list item without text, as in "1. a\n2.".
 * A no-break space gives such an item a line to draw it on.
 */
export function withDrawnEmptyListItems(markdown: string): string {
  const lines = markdown.split("\n");
  if (!lines.some((line) => BARE_ITEM.test(line))) return markdown;
  // The visitor skips lines that hold only container markers, so what it visits is no empty item.
  const visited = new Set<number>();
  visitMarkdownLines(markdown, (_line, start) => visited.add(start));
  const columns = (prefix: string) => prefix.replaceAll("\t", "    ").length;
  const quotes = (prefix: string) => prefix.split(">").length;
  let start = 0;
  return lines
    .map((line, index) => {
      const lineStart = start;
      start += line.length + 1;
      const [, before, marker] = BARE_ITEM.exec(line) ?? [];
      if (before === undefined || marker === undefined || visited.has(lineStart)) return line;
      let nextIndex = index + 1;
      while (nextIndex < lines.length && !LINE_PREFIX.test(lines[nextIndex]!)) nextIndex += 1;
      const next = lines[nextIndex] ?? "";
      const prefix = LINE_PREFIX.exec(next)?.[1] ?? "";
      // Text indented to the item's content is its own, or would become so after a blank line.
      if (quotes(prefix) === quotes(before) && columns(prefix) > columns(before) + marker.length) {
        return line;
      }
      const drawn = `${line.trimEnd()} \u00a0`;
      // Text right below would continue the new line, so a blank line keeps it out of the item.
      return next && nextIndex === index + 1 && !ITEM_START.test(next)
        ? `${drawn}\n${prefix.slice(0, prefix.lastIndexOf(">") + 1)}`
        : drawn;
    })
    .join("\n");
}

export function fileQuotePreview(record: ReviewCommentContextRecord) {
  // A selection within an excerpt can have a zero-based index relative to that excerpt.
  const firstLine = Number(/^L(\d+)/u.exec(record.rangeLabel)?.[1]) || record.startIndex + 1;
  const lines = record.diff.split(/\r?\n/, 2).map((text, offset) => ({
    number: firstLine + offset,
    text,
  }));
  return {
    lines,
    code: lines.some((line) => line.text.length > 1_000)
      ? null
      : lines.map((line) => line.text).join("\n"),
  };
}

export function splitUserMessageFileQuotes(
  source: string,
  records?: readonly ComposerContextRecord[],
) {
  const quotes: { record: ReviewCommentContextRecord; start: number }[] = [];
  if (!records?.some((record) => record.kind === "review-comment")) {
    return { text: source, quotes };
  }
  let text = "";
  let cursor = 0;
  for (const ref of collectComposerContextReferences(source)) {
    if (ref.kind !== "review-comment") continue;
    const record = records.find((item) => item.contextId === ref.contextId);
    if (
      record?.kind !== "review-comment" ||
      !("sectionId" in record) ||
      record.pullRequest ||
      !isFileQuoteReviewComment(record)
    ) {
      continue;
    }
    quotes.push({ record, start: ref.start });
    text += source.slice(cursor, ref.start);
    cursor = ref.end;
    if (source[cursor] === " " && (!text || text.endsWith(" "))) cursor++;
  }
  return { text: text + source.slice(cursor), quotes };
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
  readonly context?: { readonly guest?: GuestMessageAttribution | undefined } | undefined;
}): {
  readonly text: string;
  readonly attribution: "automation" | "agent" | "t3code" | "guest" | null;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
  /** Set when `attribution` is "guest". */
  readonly guestName?: string;
} {
  if (message.role !== "user") {
    return { text: message.text, attribution: null, scheduledTaskId: undefined };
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
      // The task stayed on the other machine, so there is none here to look up or open.
      scheduledTaskId: MOVED_MESSAGE_ID.test(message.id ?? "")
        ? undefined
        : message.scheduledTaskId,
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
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent | undefined;
  readonly projectedItem?:
    | { readonly item: { readonly status: OrchestrationV2TurnItem["status"] } }
    | undefined;
};

function isSteerIntent(intent: OrchestrationV2UserMessageInputIntent | undefined) {
  return intent === "steer" || intent === "promoted_queued_to_steer";
}

/** Whether the label on the steer above also holds for this one: a read steer's does not cover an unread one. */
export function continuesSteerLabel(
  message: Pick<GroupableUserMessage, "inputIntent" | "projectedItem">,
  previous: Pick<GroupableUserMessage, "inputIntent" | "projectedItem">,
) {
  return (
    isSteerIntent(message.inputIntent) &&
    isSteerIntent(previous.inputIntent) &&
    (message.projectedItem?.item.status !== "pending" ||
      previous.projectedItem?.item.status === "pending")
  );
}

/** What the label on a user message says about its delivery, or null for no label. */
export function resolveUserMessageDelivery(input: {
  readonly intent: OrchestrationV2UserMessageInputIntent | undefined;
  readonly status: OrchestrationV2TurnItem["status"] | undefined;
  readonly continuesSteer: boolean;
}): {
  readonly isSteer: boolean;
  readonly state: "unread" | "cancelled" | "failed" | "delivered";
} | null {
  const isSteer = isSteerIntent(input.intent);
  // A queued message whose turn could not start is failed.
  if (input.status === "failed") return { isSteer, state: "failed" };
  if (!isSteer) return null;
  if (input.status === "cancelled") return { isSteer, state: "cancelled" };
  if (input.continuesSteer) return null;
  return { isSteer, state: input.status === "pending" ? "unread" : "delivered" };
}

export function resolveUserMessageGrouping(
  message: GroupableUserMessage | undefined,
  previous: GroupableUserMessage | undefined,
  next: GroupableUserMessage | undefined,
) {
  const isOwnMessage = (value: GroupableUserMessage | undefined) =>
    value?.role === "user" && resolveUserMessagePresentation(value).attribution === null;
  const groupedWithPrevious = isOwnMessage(message) && isOwnMessage(previous);
  return {
    groupedWithPrevious,
    groupedWithNext: isOwnMessage(message) && isOwnMessage(next),
    continuesSteer:
      groupedWithPrevious &&
      message !== undefined &&
      previous !== undefined &&
      continuesSteerLabel(message, previous),
  };
}
