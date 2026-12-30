import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import {
  DIRECTION_MARK,
  markdownLineDirections,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";

// Anything markdown would draw differently from plain text: inline syntax, links and bare URLs,
// mail addresses, model mentions, list items, setext underlines and rules, indented code.
const MARKDOWN_HINT =
  /[`*_~[\]<>#|\\$&@]|:\/\/|www\.|model:|^[ \t]*(?:[-+]|\d+[.)])[ \t]|^[ \t]*[-=]+[ \t]*$|^(?: {4}|\t)/im;
const MARKDOWN_SYNTAX = /[\\`*_~[\]<>#|&$]/g;
// A label is literal text, so one that opens like a list item (`1. `, `- `), or is all a rule
// (`---`) or a setext underline (`===`), has that marker escaped. `-config.ts` is left alone.
const LIST_MARKER = /^(\s*)(?:(\d+)([.)])(?=\s|$)|([-+](?=\s|$)|[-=](?=[-=\s]*$)))/;
// A `$skill` mention under any currency sign, as apps/mobile recognises them.
const SKILL_MENTION = /\p{Sc}[A-Za-z0-9]/u;
const MAX_CACHED = 256;

const EMPTY_ATTACHMENT_IDS: ReadonlySet<string> = new Set();

/** Attachments a user message's text references as inline chips. */
export function inlineReferencedAttachmentIds(message: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
}): ReadonlySet<string> {
  const records = message.context?.records ?? [];
  if (records.length === 0) return EMPTY_ATTACHMENT_IDS;
  const referenced = new Set(
    collectComposerContextReferences(message.text).map((reference) => reference.contextId),
  );
  if (referenced.size === 0) return EMPTY_ATTACHMENT_IDS;
  return new Set(
    records.flatMap((record) =>
      "attachmentId" in record && referenced.has(record.contextId) ? [record.attachmentId] : [],
    ),
  );
}

/** A saved key reads as its name, as the bubble shows other context chips by their labels. */
export function withSecretNames(text: string): string {
  const secrets = pastedSecretReferenceFiles(text);
  let named = text;
  for (let index = secrets.length - 1; index >= 0; index--) {
    const { name, start, end } = secrets[index]!;
    named = named.slice(0, start) + name + named.slice(end);
  }
  return named;
}

/**
 * A user message without its citations: the bubble draws each as a chip above the text, where
 * apps/mobile draws it inline, so the text keeps only what was typed around it.
 */
export function withoutAssistantCitations(text: string): string {
  const citations = collectAssistantCitations(text);
  if (citations.length === 0) return text;
  let typed = "";
  let cursor = 0;
  for (const citation of citations) {
    typed += text.slice(cursor, citation.start);
    cursor = citation.end;
    // The composer follows a chip with one space, which would double the space before it.
    if (text[cursor] === " " && (typed === "" || /\s$/.test(typed))) cursor += 1;
  }
  const rest = text.slice(cursor);
  // A chip on its own first line leaves that line empty, and plain text would draw it.
  return typed === "" ? rest.replace(/^(?:[ \t]*\r?\n)+/, "") : typed + rest;
}

const FIRST_LETTER = /\p{L}/u;

/**
 * Plain text as runs of lines that read one way, because a text node has one side for all of its
 * lines. Null when the whole text reads one way. Nitro's Text cannot be selected, so a mark that
 * gives a line its direction never reaches a copy.
 */
export function plainTextRuns(
  text: string,
): ReadonlyArray<{ readonly text: string; readonly direction: TextDirection }> | null {
  const directions = markdownLineDirections(text);
  if (directions === null) return null;
  const runs: Array<{ text: string; direction: TextDirection }> = [];
  for (const [index, line] of text.split("\n").entries()) {
    const direction = directions[index] ?? "ltr";
    const first = FIRST_LETTER.exec(line)?.[0];
    const marked =
      (first ? textDirection(first) : "ltr") === direction
        ? line
        : DIRECTION_MARK[direction] + line;
    const run = runs.at(-1);
    // A space gives an empty line its height at the end of a node.
    if (run?.direction === direction) run.text += `\n${marked || " "}`;
    else runs.push({ text: marked || " ", direction });
  }
  return runs;
}

const cache = new Map<string, string>();

/**
 * A user message as the markdown its bubble renders, or null when plain text draws the same and
 * the bubble keeps its cheaper text node. `source` is the message's text and `shown` what the
 * bubble shows as plain text; context references read as their labels in both. The typed line
 * breaks stay as written: the bubble's view keeps them (`preserveSoftBreaks`).
 */
export function userMessageMarkdown(source: string, shown: string): string | null {
  if (!MARKDOWN_HINT.test(shown) && !SKILL_MENTION.test(shown)) return null;
  let markdown = cache.get(source);
  if (markdown === undefined) {
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    markdown = withoutAssistantCitations(
      replaceComposerContextReferences(source, (reference) =>
        (reference.label || reference.kind)
          .replace(MARKDOWN_SYNTAX, "\\$&")
          .replace(LIST_MARKER, (_, space: string, digits = "", dot = "", bullet = "") =>
            bullet === "" ? `${space}${digits}\\${dot}` : `${space}\\${bullet}`,
          ),
      ),
    )
      // Leading blank lines go, but not the indent that makes a first line code.
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd();
    cache.set(source, markdown);
  }
  return markdown;
}
