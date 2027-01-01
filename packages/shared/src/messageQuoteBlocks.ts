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
  /** `text` as written; `markdown` also defines the references whose definitions other blocks hold. */
  | { readonly kind: "text"; readonly text: string; readonly markdown: string }
  | { readonly kind: "quote"; readonly citation: AssistantCitation }
  | { readonly kind: "reply"; readonly record: ResponseContextRecord };

type ContextRecords = OrchestrationMessageContext["records"];

const CONTEXT_LINK = /\[(?:\\.|[^[\]\\])*\]\((t3-context:\/\/[^)\s]+)\)/g;

function responseRecord(href: string, records: ContextRecords | undefined) {
  const reference = parseComposerContextHref(href);
  if (reference?.kind !== "response") return undefined;
  const record = records?.find((entry) => entry.contextId === reference.contextId);
  return record?.kind === "response" && "citation" in record ? record : undefined;
}

/**
 * Where the message has links a card can replace, and its reference definitions in order. A link
 * stays text inside code, inside a table, bold, italic or strikethrough, and partway through a line
 * of a quote, list or heading, since splitting there would break the markdown around it.
 */
function readMessage(text: string) {
  const links = new Set<string>();
  const definitions: string[] = [];
  const visit = (node: MarkdownNode, contained: boolean) => {
    const start = node.position?.start.offset ?? 0;
    const end = node.position?.end.offset ?? 0;
    if (node.type === "link") {
      if (!contained || start === 0 || text[start - 1] === "\n") links.add(`${start}:${end}`);
      return;
    }
    if (node.type === "definition") {
      definitions.push(text.slice(start, end).replace(/\r?\n[ \t>]*/g, " "));
      return;
    }
    if (
      node.type === "emphasis" ||
      node.type === "strong" ||
      node.type === "delete" ||
      node.type === "table"
    )
      return;
    if (!("children" in node)) return;
    const inside = contained || (node.type !== "root" && node.type !== "paragraph");
    for (const child of node.children) visit(child, inside);
  };
  visit(parser.parse(text), false);
  return { links, definitions };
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
  if (cards.length === 0) return [{ kind: "text", text, markdown: text }];

  const { links, definitions } = readMessage(text);
  const blocks: MessageQuoteBlock[] = [];
  let cursor = 0;
  const pushText = (value: string) => {
    // Spaces between a card and text on its line separate them; a later line's can be markdown.
    const inline = cursor > 0 ? value.replace(/^[^\S\n]+(?=\S)/, "") : value;
    const fragment = inline.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
    if (fragment.trim().length === 0) return;
    // The first definition of a label wins, so the message's own order leads.
    const markdown =
      definitions.length > 0 && fragment !== text && fragment.includes("[")
        ? `${definitions.join("\n")}\n\n${fragment}`
        : fragment;
    blocks.push({ kind: "text", text: fragment, markdown });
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
