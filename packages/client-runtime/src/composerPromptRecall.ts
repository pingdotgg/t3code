import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  EnvironmentContextRecord,
  type ComposerContextRecord,
  type OrchestrationMessageContext,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  indexOfStandaloneTerminalLabel,
  legacyReviewCommentSpans,
} from "@t3tools/shared/composerContextLegacy";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
  sanitizeComposerContextLabel,
} from "@t3tools/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import { imageMimeType } from "@t3tools/shared/image";
import { trimMessageText } from "@t3tools/shared/model";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { videoMimeType } from "@t3tools/shared/video";
import * as Schema from "effect/Schema";

import { collectComposerPromptInlineTokens } from "./composerEditor/mentions.ts";

export const PLAN_IMPLEMENTATION_PROMPT_PREFIX = "PLEASE IMPLEMENT THIS PLAN:\n";

const CLAUDE_ULTRATHINK_PREFIX = "Ultrathink:\n";
const LEGACY_CONTEXT_TAGS = ["terminal_context", "element_context", "preview_annotation"] as const;

const isThreadContextRecord = Schema.is(ThreadContextRecord);
const isEnvironmentContextRecord = Schema.is(EnvironmentContextRecord);

/** Thread and machine mentions; the draft holds these records, so recall can restore their chips. */
export interface ComposerPromptHistoryMentions {
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly environmentContexts: ReadonlyArray<EnvironmentContextRecord>;
}

function trimmedEnd(text: string, end: number): number {
  let trimmed = end;
  while (trimmed > 0 && /\s/.test(text[trimmed - 1]!)) trimmed -= 1;
  return trimmed;
}

/**
 * The appended context block that ends `text.slice(0, end)`. It opens on the first opening line
 * after any earlier closing line of the same tag, so a block the user wrote before it stays.
 */
function trailingLegacyContext(text: string, end: number) {
  for (const tag of LEGACY_CONTEXT_TAGS) {
    const close = `\n</${tag}>`;
    if (!text.endsWith(close, end)) continue;
    const open = `<${tag}>\n`;
    const closeAt = end - close.length;
    const previousClose = closeAt > 0 ? text.lastIndexOf(close, closeAt - 1) : -1;
    let start = 0;
    if (previousClose >= 0 || !text.startsWith(open)) {
      const lineBreak = text.indexOf(`\n${open}`, Math.max(previousClose, 0));
      if (lineBreak < 0) return null;
      start = lineBreak + 1;
    }
    if (start + open.length > closeAt) return null;
    return { tag, start, body: text.slice(start + open.length, closeAt) };
  }
  return null;
}

function stripInlineTerminalLabels(prompt: string, headers: ReadonlyArray<string>): string {
  let result = prompt;
  for (const header of headers) {
    const match = /^(.+?) lines? (\d+(?:-\d+)?)$/.exec(header);
    if (!match) continue;
    const label = `@${match[1]!.trim().toLowerCase().replace(/\s+/g, "-")}:${match[2]}`;
    const index = indexOfStandaloneTerminalLabel(result, label);
    if (index < 0) continue;
    let end = index + label.length;
    let start = index;
    if (result[end] === " ") end += 1;
    else if (result[start - 1] === " ") start -= 1;
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}

export function recallableComposerPrompt(
  messageText: string,
  keptContextIds: ReadonlySet<string> = new Set(),
): string {
  let prompt = trimMessageText(messageText);
  if (prompt.startsWith(CLAUDE_ULTRATHINK_PREFIX)) {
    prompt = prompt.slice(CLAUDE_ULTRATHINK_PREFIX.length);
  }

  // Parsed once and peeled by offset: reparsing after every block is quadratic in a long message.
  const reviewComments = legacyReviewCommentSpans(prompt);
  const terminalHeaders: string[] = [];
  let end = prompt.length;
  for (;;) {
    const review = reviewComments.at(-1);
    if (review && review.end >= end) {
      reviewComments.pop();
      if (review.end === end) end = trimmedEnd(prompt, review.start);
      continue;
    }
    const legacy = trailingLegacyContext(prompt, end);
    if (!legacy) break;
    if (
      legacy.tag === "preview_annotation" &&
      /^<preview_annotation>\s*$/m.test(legacy.body) &&
      !/^(?:Id|Page|Comment|Targets): /m.test(legacy.body)
    )
      break;
    const headers = Array.from(legacy.body.matchAll(/^- (.+):$/gm), (match) => match[1]!);
    if (legacy.tag !== "preview_annotation" && headers.length === 0) break;
    if (legacy.tag === "terminal_context") terminalHeaders.push(...headers);
    end = trimmedEnd(prompt, legacy.start);
  }
  prompt = stripInlineTerminalLabels(prompt.slice(0, end), terminalHeaders);

  // Chips without a record the draft can hold would render as unavailable.
  for (const reference of [...collectComposerContextReferences(prompt)].reverse()) {
    if (keptContextIds.has(reference.contextId)) continue;
    let { start, end } = reference;
    if (prompt[end] === " ") end += 1;
    else if (prompt[start - 1] === " ") start -= 1;
    prompt = prompt.slice(0, start) + prompt.slice(end);
  }

  const trimmed = trimMessageText(prompt);
  if (
    trimmed === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT ||
    trimmed.startsWith(PLAN_IMPLEMENTATION_PROMPT_PREFIX)
  ) {
    return "";
  }
  return trimmed;
}

/**
 * A sent message's text as the composer can hold it, with the mention records its chips need.
 * `attachmentChips` maps the context ids of attachments put back in the draft to their new chips.
 * `extraKeptContextIds` preserves additional context chips whose records the caller keeps directly.
 */
export function recallComposerMessage(
  message: {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
  },
  attachmentChips: ReadonlyMap<string, string> = new Map(),
  extraKeptContextIds: ReadonlySet<string> = new Set(),
): {
  readonly prompt: string;
  readonly mentions: ComposerPromptHistoryMentions;
} {
  const records = message.context?.records ?? [];
  const threadRecords = records.filter(isThreadContextRecord);
  const environmentRecords = records.filter(isEnvironmentContextRecord);
  const prompt = restoreTrailingTokenSpace(
    replaceComposerContextReferences(
      recallableComposerPrompt(
        message.text,
        new Set([
          ...[...threadRecords, ...environmentRecords].map((record) => record.contextId),
          ...attachmentChips.keys(),
          ...extraKeptContextIds,
        ]),
      ),
      (occurrence) => attachmentChips.get(occurrence.contextId) ?? occurrence.source,
    ),
    collectComposerPromptInlineTokens,
  );
  // A record whose chip is gone from the text would put the chip back when written to the draft.
  const referenced = new Set<string>(
    collectComposerContextReferences(prompt).map((reference) => reference.contextId),
  );
  return {
    prompt,
    mentions: {
      threadContexts: threadRecords.filter((record) => referenced.has(record.contextId)),
      environmentContexts: environmentRecords.filter((record) => referenced.has(record.contextId)),
    },
  };
}

export interface RestoredComposerAttachmentSummary {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly isMedia: boolean;
}

/**
 * Reconstructs prompt text and context records for a rewound user message on mobile clients:
 * remaps attachment context bindings to newly created local attachment ids, cleans prompt prefixes,
 * synthesizes inline file chips for non-media files sent without one, and drops unreferenced records.
 */
export function buildRevertedComposerDraft(
  message: {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly attachments?: ReadonlyArray<Pick<ChatAttachment, "id">> | undefined;
  },
  restoredAttachments: ReadonlyArray<RestoredComposerAttachmentSummary>,
): {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
} {
  const newAttachmentIdByOldId = new Map<string, string>();
  const originalAttachments = message.attachments ?? [];
  for (let index = 0; index < originalAttachments.length; index += 1) {
    const original = originalAttachments[index];
    const restored = restoredAttachments[index];
    if (original && restored) {
      newAttachmentIdByOldId.set(original.id, restored.id);
    }
  }

  const remappedRecords: ComposerContextRecord[] = [];
  for (const record of message.context?.records ?? []) {
    if ("attachmentId" in record) {
      const nextAttachmentId = newAttachmentIdByOldId.get(record.attachmentId);
      if (nextAttachmentId === undefined) continue;
      remappedRecords.push({ ...record, attachmentId: nextAttachmentId });
      continue;
    }
    remappedRecords.push(record);
  }

  const keptContextIds = new Set<string>(remappedRecords.map((record) => record.contextId));
  let text = recallComposerMessage(message, new Map(), keptContextIds).prompt;

  const referenced = new Set(
    collectComposerContextReferences(text).map(
      (reference) => `${reference.kind}:${reference.contextId}`,
    ),
  );
  const usedIds = new Set<string>(remappedRecords.map((record) => record.contextId));
  for (const attachment of restoredAttachments) {
    if (
      attachment.isMedia ||
      imageMimeType(attachment) !== null ||
      videoMimeType(attachment) !== null ||
      voiceMessageDuration(attachment) !== null
    ) {
      continue;
    }
    let record = remappedRecords.find(
      (candidate) =>
        candidate.kind === "file" &&
        "attachmentId" in candidate &&
        candidate.attachmentId === attachment.id,
    );
    if (!record) {
      const baseId = attachment.id.replace(/[^a-z0-9_-]/gi, "_").slice(0, 110) || "file";
      let contextId = baseId;
      for (let suffix = 2; usedIds.has(contextId); suffix += 1) contextId = `${baseId}_${suffix}`;
      usedIds.add(contextId);
      record = {
        version: 1,
        contextId: ComposerContextId.make(contextId),
        kind: "file",
        label: sanitizeComposerContextLabel(attachment.name, "file"),
        attachmentId: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      };
      remappedRecords.push(record);
    }
    const key = `${record.kind}:${record.contextId}`;
    if (!referenced.has(key)) {
      text += `${text.length > 0 && !/\s$/.test(text) ? " " : ""}${formatComposerContextReference(record)} `;
      referenced.add(key);
    }
  }

  const finalReferenced = new Set<string>(
    collectComposerContextReferences(text).map((reference) => reference.contextId),
  );
  for (const record of remappedRecords) {
    if (
      finalReferenced.has(record.contextId) &&
      record.kind === "preview-annotation" &&
      "screenshotContextId" in record &&
      record.screenshotContextId
    ) {
      finalReferenced.add(record.screenshotContextId);
    }
  }
  const records = remappedRecords.filter((record) => finalReferenced.has(record.contextId));
  return { text, records };
}
