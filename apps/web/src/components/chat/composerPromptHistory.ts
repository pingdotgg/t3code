import "../../composer-markdown-math";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  EnvironmentContextRecord,
  type OrchestrationMessageContext,
  ThreadContextRecord,
} from "@t3tools/contracts";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { legacyReviewCommentSpans } from "@t3tools/shared/composerContextLegacy";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import { trimMessageText } from "@t3tools/shared/model";
import { Schema } from "effect";
import { collectComposerPromptInlineTokens } from "@t3tools/client-runtime/composer-editor/mentions";
import { PLAN_IMPLEMENTATION_PROMPT_PREFIX } from "../../proposedPlan";

const CLAUDE_ULTRATHINK_PREFIX = "Ultrathink:\n";
const LEGACY_CONTEXT_TAGS = ["terminal_context", "element_context", "preview_annotation"] as const;

const isThreadContextRecord = Schema.is(ThreadContextRecord);
const isEnvironmentContextRecord = Schema.is(EnvironmentContextRecord);

type ComposerPromptHistoryMessage = Parameters<typeof resolveUserMessagePresentation>[0] & {
  readonly id: string;
  readonly context?: OrchestrationMessageContext | undefined;
};

/** Thread and machine mentions; the draft holds these records, so recall can restore their chips. */
export interface ComposerPromptHistoryMentions {
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly environmentContexts: ReadonlyArray<EnvironmentContextRecord>;
}

const NO_MENTIONS: ComposerPromptHistoryMentions = { threadContexts: [], environmentContexts: [] };

interface ComposerPromptHistoryEntry {
  readonly id: string;
  readonly prompt: string;
  readonly mentions: ComposerPromptHistoryMentions;
}

export interface ComposerPromptHistory {
  readonly entries: ReadonlyArray<ComposerPromptHistoryEntry>;
  readonly earlier: {
    readonly cursor: string;
    readonly load: () => Promise<void>;
  } | null;
}

export interface ComposerPromptHistoryPosition {
  readonly entryId: string;
  readonly recalled: string;
}

function findActive(
  entries: ReadonlyArray<ComposerPromptHistoryEntry>,
  position: ComposerPromptHistoryPosition,
): number {
  const byId = entries.findIndex((entry) => entry.id === position.entryId);
  if (byId >= 0) return byId;
  return entries.findLastIndex((entry) => entry.prompt === position.recalled);
}

interface ComposerPromptHistoryStep {
  readonly position: ComposerPromptHistoryPosition | null;
  readonly prompt: string;
  readonly mentions: ComposerPromptHistoryMentions;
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

// Alternation avoids an Electron 44 V8 (15.2) bug with `/[...]/u` right before `$` on non-BMP chars.
const INLINE_TERMINAL_LABEL_BEFORE = /(?:\p{L}|\p{N}|\p{M}|[_@.-])$/u;
const INLINE_TERMINAL_LABEL_AFTER = /^(?:[\p{L}\p{N}\p{M}_-]|[.@]+[\p{L}\p{N}\p{M}_-])/u;

function stripInlineTerminalLabels(prompt: string, headers: ReadonlyArray<string>): string {
  let result = prompt;
  for (const header of headers) {
    const match = /^(.+?) lines? (\d+(?:-\d+)?)$/.exec(header);
    if (!match) continue;
    const label = `@${match[1]!.trim().toLowerCase().replace(/\s+/g, "-")}:${match[2]}`;
    let index = result.indexOf(label);
    while (
      index !== -1 &&
      (INLINE_TERMINAL_LABEL_BEFORE.test(result.slice(Math.max(0, index - 2), index)) ||
        INLINE_TERMINAL_LABEL_AFTER.test(result.slice(index + label.length)))
    ) {
      index = result.indexOf(label, index + 1);
    }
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
  for (const reference of collectComposerContextReferences(prompt).toReversed()) {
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
 */
export function recallComposerMessage(
  message: Pick<ComposerPromptHistoryMessage, "text" | "context">,
  attachmentChips: ReadonlyMap<string, string> = new Map(),
): Pick<ComposerPromptHistoryEntry, "prompt" | "mentions"> {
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

export function buildComposerPromptHistoryEntries(
  messages: ReadonlyArray<ComposerPromptHistoryMessage>,
): ComposerPromptHistoryEntry[] {
  const entries: ComposerPromptHistoryEntry[] = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    // Automations and other agents send user-role messages; recall only what the user typed.
    if (resolveUserMessagePresentation(message).attribution !== null) continue;
    const { prompt, mentions } = recallComposerMessage(message);
    if (prompt.length === 0) continue;
    const entry = { id: message.id, prompt, mentions };
    const previous = entries[entries.length - 1];
    if (previous && previous.prompt === prompt) {
      entries[entries.length - 1] = entry;
      continue;
    }
    entries.push(entry);
  }
  return entries;
}

function recall(entry: ComposerPromptHistoryEntry): ComposerPromptHistoryStep {
  return {
    position: { entryId: entry.id, recalled: entry.prompt },
    prompt: entry.prompt,
    mentions: entry.mentions,
  };
}

export function stepComposerPromptHistory(input: {
  readonly direction: "backward" | "forward";
  readonly entries: ReadonlyArray<ComposerPromptHistoryEntry>;
  readonly position: ComposerPromptHistoryPosition | null;
  readonly currentPrompt: string;
}): ComposerPromptHistoryStep | null {
  const { entries, position, currentPrompt } = input;
  const activeIndex =
    position && position.recalled === currentPrompt ? findActive(entries, position) : -1;

  if (input.direction === "backward") {
    if (activeIndex < 0 && currentPrompt.length > 0) return null;
    const entry = entries[activeIndex < 0 ? entries.length - 1 : activeIndex - 1];
    if (!entry) return null;
    return recall(entry);
  }

  if (activeIndex < 0) return null;
  const entry = entries[activeIndex + 1];
  if (!entry) return { position: null, prompt: "", mentions: NO_MENTIONS };
  return recall(entry);
}
