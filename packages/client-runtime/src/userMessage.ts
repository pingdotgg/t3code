import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextId,
  ComposerContextRecord,
  GuestMessageAttribution,
  OrchestrationMessageContext,
  ReviewCommentContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2IdleCompaction,
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import {
  collectComposerContextReferences,
  formatComposerContextHref,
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
  sanitizeComposerContextLabel,
  THREAD_GROUP_CONTEXT_KIND,
  threadGroupReferenceRuns,
} from "@t3tools/shared/composerContextReferences";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { imageMimeType } from "@t3tools/shared/image";
import { isFileQuoteReviewComment } from "@t3tools/shared/reviewCommentFormat";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { videoMimeType } from "@t3tools/shared/video";
import { type M, mSource, msg, part, plural } from "gt-i18n";

import { threadKey } from "./state/entities.ts";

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

function isSteerIntent(intent: OrchestrationV2UserMessageInputIntent | undefined) {
  return intent === "steer" || intent === "promoted_queued_to_steer";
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
  const isSteer = (value: GroupableUserMessage | undefined) => isSteerIntent(value?.inputIntent);
  const groupedWithPrevious = isOwnMessage(message) && isOwnMessage(previous);
  return {
    groupedWithPrevious,
    groupedWithNext: isOwnMessage(message) && isOwnMessage(next),
    continuesSteer: groupedWithPrevious && isSteer(message) && isSteer(previous),
  };
}

export interface UserMessageThreadGroup {
  readonly name: string;
  readonly source: string;
  readonly members: ReadonlyArray<ThreadContextRecord>;
}

const NO_THREAD_GROUPS: ReadonlyMap<string, UserMessageThreadGroup> = new Map();

/** What a group chip shows beside the group's name. */
export function threadGroupCountLabel(count: number, resolve: M = mSource): string {
  return resolve(
    msg`${plural({ count }, { one: part`${{ count }} thread`, other: part`${{ count }} threads` })}`,
  );
}

/** A group chip's whole label, where a chip shows one line of text. */
export function threadGroupChipLabel(name: string, count: number, resolve: M = mSource): string {
  return `${name} · ${threadGroupCountLabel(count, resolve)}`;
}

export interface ThreadGroupChipRun {
  readonly source: string;
  readonly start: number;
  readonly end: number;
  readonly name: string;
  readonly threadCount: number;
}

/** The composer's group chips: runs of adjacent threads from one group, by thread context id. */
export function threadGroupChipRuns(
  text: string,
  groups: ReadonlyMap<string, ThreadGroup>,
): ThreadGroupChipRun[] {
  if (groups.size < 2) return [];
  return threadGroupReferenceRuns(text, (id) => groups.get(id)).map((run) => ({
    source: text.slice(run.start, run.end),
    start: run.start,
    end: run.end,
    name: run.group.name,
    threadCount: new Set(run.contextIds).size,
  }));
}

/** Whether a group chip already shows this reference. */
export function inThreadGroupChip(
  range: { readonly start: number; readonly end: number },
  runs: ReadonlyArray<ThreadGroupChipRun>,
): boolean {
  return runs.some((run) => run.start <= range.start && range.end <= run.end);
}

/**
 * Swaps each run of thread references from one group for a single
 * `t3-context://v1/thread-group/group-N` reference to render; `groups` maps each id back.
 */
export function collapseThreadGroupReferences(
  text: string,
  recordsById: ReadonlyMap<string, ComposerContextRecord>,
  groupOf: (record: ThreadContextRecord) => ThreadGroup | null | undefined,
): { text: string; groups: ReadonlyMap<string, UserMessageThreadGroup> } {
  const threadRecord = (contextId: string) => {
    const record = recordsById.get(contextId);
    return record && !("payload" in record) && record.kind === "thread" ? record : null;
  };
  const runs = threadGroupReferenceRuns(text, (contextId) => {
    const record = threadRecord(contextId);
    return record ? groupOf(record) : null;
  });
  if (runs.length === 0) return { text, groups: NO_THREAD_GROUPS };
  const groups = new Map<string, UserMessageThreadGroup>();
  let collapsed = "";
  let offset = 0;
  runs.forEach((run, index) => {
    const contextId = `group-${index}`;
    const name = sanitizeComposerContextLabel(run.group.name, "thread");
    groups.set(contextId, {
      name,
      source: text.slice(run.start, run.end),
      members: [...new Set(run.contextIds)].flatMap((id) => threadRecord(id) ?? []),
    });
    const href = formatComposerContextHref(
      THREAD_GROUP_CONTEXT_KIND,
      contextId as ComposerContextId,
    );
    collapsed += `${text.slice(offset, run.start)}[${name}](${href})`;
    offset = run.end;
  });
  return { text: collapsed + text.slice(offset), groups };
}

export interface ThreadGroupMember {
  readonly contextId: string;
  readonly title: string;
  /** Null when the draft or message no longer carries the thread's context record. */
  readonly thread: ScopedThreadRef | null;
}

/** The threads a group chip's source references, in order, for a list that opens each one. */
export function threadGroupMembers(
  source: string,
  records: ReadonlyArray<ComposerContextRecord> | undefined,
): ThreadGroupMember[] {
  const references = collectComposerContextReferences(source);
  return references
    .filter(
      (reference, index) =>
        references.findIndex((other) => other.contextId === reference.contextId) === index,
    )
    .map((reference) => {
      const record = records?.find((entry) => entry.contextId === reference.contextId);
      return record && !("payload" in record) && record.kind === "thread"
        ? {
            contextId: reference.contextId,
            title: record.title,
            thread: { environmentId: record.environmentId, threadId: record.threadId },
          }
        : { contextId: reference.contextId, title: reference.label, thread: null };
    });
}

/** The thread records in a message's context, whose groups decide its group chips. */
export function contextThreadRecords(
  records: ReadonlyArray<ComposerContextRecord> | undefined,
): ThreadContextRecord[] {
  return (records ?? []).flatMap((record) =>
    !("payload" in record) && record.kind === "thread" ? [record] : [],
  );
}

/** Each thread record's group by context id, from groups keyed by `threadKey`. */
export function threadGroupsByContextId(
  threads: ReadonlyArray<ThreadContextRecord>,
  groups: ReadonlyMap<string, ThreadGroup | null>,
): ReadonlyMap<string, ThreadGroup> {
  const byContextId = new Map<string, ThreadGroup>();
  for (const thread of threads) {
    const group = groups.get(threadKey(thread));
    if (group) byContextId.set(thread.contextId, group);
  }
  return byContextId;
}
