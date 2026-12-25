import {
  splitMessageQuoteBlocks as splitQuoteBlocks,
  type MessageQuoteBlock,
} from "@t3tools/shared/messageQuoteBlocks";

import { markdownReferenceDefinitions, withReferenceDefinitions } from "../../lib/markdownDocument";

/** Each text fragment renders as its own document, so it carries the message's reference definitions. */
export function splitMessageQuoteBlocks(
  ...[text, records]: Parameters<typeof splitQuoteBlocks>
): MessageQuoteBlock[] {
  const blocks = splitQuoteBlocks(text, records);
  if (blocks.length === 1) return blocks;
  const definitions = markdownReferenceDefinitions(text);
  return blocks.map((block) =>
    block.kind === "text"
      ? { ...block, text: withReferenceDefinitions(block.text, definitions) }
      : block,
  );
}
