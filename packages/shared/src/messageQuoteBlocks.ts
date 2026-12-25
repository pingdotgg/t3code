import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type {
  OrchestrationMessageContext,
  ResponseContextRecord,
} from "@t3tools/contracts/composerContext";
import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { collectAssistantCitations } from "./assistantCitations.ts";
import { parseComposerContextHref } from "./composerContextReferences.ts";
import { remarkKeepWindowsProsePaths } from "./markdownWindowsPaths.ts";

type MarkdownNode = Root | RootContent;

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsProsePaths);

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
  visit(parser.parse(text));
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
  const blocks: MessageQuoteBlock[] = [];
  let cursor = 0;
  const pushText = (value: string) => {
    // Spaces between a card and text on its line separate them; a later line's can be markdown.
    const inline = cursor > 0 ? value.replace(/^[^\S\n]+(?=\S)/, "") : value;
    const fragment = inline.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
    if (fragment.trim().length > 0) blocks.push({ kind: "text", text: fragment });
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
