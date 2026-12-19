import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { legacyReviewCommentSpans } from "@t3tools/shared/composerContextLegacy";
import { trimMessageText } from "@t3tools/shared/model";

// apps/web's composerPromptHistory: what ArrowUp puts back in the composer is the text the user
// wrote, without the context T3 Code appended to it on send.

const CLAUDE_ULTRATHINK_PREFIX = "Ultrathink:\n";
// apps/web's proposedPlan prefix: a plan another client implemented is not a prompt to recall.
const PLAN_IMPLEMENTATION_PROMPT_PREFIX = "PLEASE IMPLEMENT THIS PLAN:\n";
const LEGACY_CONTEXT_TAGS = ["terminal_context", "element_context", "preview_annotation"] as const;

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
