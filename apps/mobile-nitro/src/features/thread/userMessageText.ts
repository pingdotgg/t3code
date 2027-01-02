import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { withLiteralBareMarkers } from "@t3tools/client-runtime/user-message";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  isInsideMarkdownCode,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";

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

const cache = new Map<string, string>();

/** Escapes text so markdown draws it as written. */
const literal = (text: string) =>
  text
    .replace(MARKDOWN_SYNTAX, "\\$&")
    .replace(LIST_MARKER, (_, space: string, digits = "", dot = "", bullet = "") =>
      bullet === "" ? `${space}${digits}\\${dot}` : `${space}\\${bullet}`,
    );

/**
 * Quotes that stay in the text read as their words, on one line so they do not end the bold, list
 * item or blockquote they are in. Code already draws them as written.
 */
function withLiteralCitations(source: string): string {
  let result = "";
  let cursor = 0;
  for (const citation of collectAssistantCitations(source)) {
    const plain = assistantCitationsToPlainText(citation.source);
    result += source.slice(cursor, citation.start);
    result += isInsideMarkdownCode(source, citation.start + 1)
      ? plain
      : literal(plain.replace(/\s*\n\s*/g, " "));
    cursor = citation.end;
  }
  return result + source.slice(cursor);
}

/**
 * A user message as the markdown its bubble renders, or null when plain text draws the same and
 * the bubble keeps its cheaper text node. `source` is the message's text and `shown` what the
 * bubble shows as plain text; context references read as their labels in both, and quotes as their
 * words. The typed line breaks stay as written: the bubble's view keeps them (`preserveSoftBreaks`).
 */
export function userMessageMarkdown(source: string, shown: string): string | null {
  if (!MARKDOWN_HINT.test(shown) && !SKILL_MENTION.test(shown)) return null;
  let markdown = cache.get(source);
  if (markdown === undefined) {
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    markdown = replaceComposerContextReferences(withLiteralCitations(source), (reference) =>
      literal(reference.label || reference.kind),
    )
      // Leading blank lines go, but not the indent that makes a first line code.
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd();
    markdown = withLiteralBareMarkers(markdown);
    cache.set(source, markdown);
  }
  return markdown;
}
