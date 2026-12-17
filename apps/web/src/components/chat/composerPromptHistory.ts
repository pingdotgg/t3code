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
import { collectComposerPromptInlineTokens } from "../../composer-editor-mentions";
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

/**
 * The legacy block that ends `prompt`, opened by the first tag after the previous block of its kind
 * closed. Scans back from the end so each strip costs only its own block on adversarial input.
 */
function trailingLegacyContext(text: string) {
  const prompt = text.trimEnd();
  for (const tag of LEGACY_CONTEXT_TAGS) {
    const close = `\n</${tag}>`;
    if (!prompt.endsWith(close)) continue;
    const closeIndex = prompt.length - close.length;
    const open = `<${tag}>\n`;
    const openIndex = prompt.indexOf(open, prompt.lastIndexOf(close, closeIndex - 1) + 1);
    if (openIndex < 0 || openIndex + open.length > closeIndex) return null;
    return {
      tag,
      before: prompt.slice(0, openIndex),
      body: prompt.slice(openIndex + open.length, closeIndex),
    };
  }
  return null;
}

function stripTrailingReviewComments(prompt: string): string {
  if (!prompt.trimEnd().endsWith("</review_comment>")) return prompt;
  let cut = prompt.length;
  for (const { start, end } of legacyReviewCommentSpans(prompt).toReversed()) {
    if (prompt.slice(end, cut).trim().length > 0) break;
    cut = start;
  }
  return cut === prompt.length ? prompt : prompt.slice(0, cut).trimEnd();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripInlineTerminalLabels(prompt: string, headers: ReadonlyArray<string>): string {
  let result = prompt;
  for (const header of headers) {
    const match = /^(.+?) lines? (\d+(?:-\d+)?)$/.exec(header);
    if (!match) continue;
    const label = `@${match[1]!.trim().toLowerCase().replace(/\s+/g, "-")}:${match[2]}`;
    const labelPattern = new RegExp(`(?<![\\w@.-])${escapeRegExp(label)}(?![\\d-])`);
    const index = result.search(labelPattern);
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

  while (prompt.length > 0) {
    const withoutReviewComments = stripTrailingReviewComments(prompt);
    if (withoutReviewComments !== prompt) {
      prompt = withoutReviewComments;
      continue;
    }
    const legacy = trailingLegacyContext(prompt);
    if (legacy) {
      // A metadata-free annotation nesting or following another opening tag is a literal example.
      if (
        legacy.tag === "preview_annotation" &&
        !/^(?:Id|Page|Comment|Targets): /m.test(legacy.body) &&
        (/^<preview_annotation>\s*$/m.test(legacy.body) ||
          (legacy.before.endsWith("\n") && legacy.before.includes("<preview_annotation>\n")))
      )
        break;
      const headers = Array.from(legacy.body.matchAll(/^- (.+):$/gm), (match) => match[1]!);
      if (legacy.tag !== "preview_annotation" && headers.length === 0) break;
      prompt = legacy.before.trimEnd();
      if (legacy.tag === "terminal_context") prompt = stripInlineTerminalLabels(prompt, headers);
      continue;
    }
    break;
  }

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
