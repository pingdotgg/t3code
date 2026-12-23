import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type {
  OrchestrationMessageContext,
  ResponseContextRecord,
} from "@t3tools/contracts/composerContext";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";

import {
  markdownReferenceDefinitions,
  parseMarkdownSource,
  withReferenceDefinitions,
  type MarkdownNode,
} from "../../lib/markdownDocument";

export type MessageQuoteBlock =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "quote"; readonly citation: AssistantCitation }
  | { readonly kind: "reply"; readonly record: ResponseContextRecord };

type ContextRecords = OrchestrationMessageContext["records"];

const CONTEXT_LINK = /\[(?:\\.|[^\]\\])*\]\((t3-context:\/\/[^)\s]+)\)/g;

function responseRecord(href: string, records: ContextRecords | undefined) {
  const reference = parseComposerContextHref(href);
  if (reference?.kind !== "response") return undefined;
  const record = records?.find((entry) => entry.contextId === reference.contextId);
  return record?.kind === "response" && "citation" in record ? record : undefined;
}

/**
 * Where the message has links a card can replace. A link inside code stays text, and so does one
 * inside bold, italic or strikethrough, since splitting there would orphan the delimiters.
 */
function linkRanges(text: string) {
  const ranges = new Set<string>();
  const visit = (node: MarkdownNode) => {
    if (node.type === "link") {
      ranges.add(`${node.position?.start.offset}:${node.position?.end.offset}`);
      return;
    }
    if (node.type === "emphasis" || node.type === "strong" || node.type === "delete") return;
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parseMarkdownSource(text));
  return ranges;
}

/**
 * Splits a sent message so each quote and replied-to response renders as its own card, as on
 * desktop. Expects context references already rewritten to `t3-context://` links.
 */
export function splitMessageQuoteBlocks(
  text: string,
  records: ContextRecords | undefined,
): MessageQuoteBlock[] {
  const cards = [
    ...collectAssistantCitations(text).map(({ citation, start, end }) => ({
      start,
      end,
      block: { kind: "quote", citation } as const,
    })),
    ...[...text.matchAll(CONTEXT_LINK)].flatMap((match) => {
      const record = responseRecord(match[1] ?? "", records);
      return record
        ? [
            {
              start: match.index,
              end: match.index + match[0].length,
              block: { kind: "reply", record } as const,
            },
          ]
        : [];
    }),
  ].sort((a, b) => a.start - b.start);
  if (cards.length === 0) return [{ kind: "text", text }];

  const links = linkRanges(text);
  // Each fragment renders as its own document, so it carries the message's reference definitions.
  const definitions = markdownReferenceDefinitions(text);
  const blocks: MessageQuoteBlock[] = [];
  let cursor = 0;
  const pushText = (value: string) => {
    // Drop only the blank lines around a card: the first line's indentation can be markdown.
    const fragment = value.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
    if (fragment.trim().length > 0) {
      blocks.push({ kind: "text", text: withReferenceDefinitions(fragment, definitions) });
    }
  };
  for (const card of cards) {
    if (!links.has(`${card.start}:${card.end}`)) continue;
    pushText(text.slice(cursor, card.start));
    blocks.push(card.block);
    cursor = card.end;
  }
  pushText(text.slice(cursor));
  return blocks;
}
