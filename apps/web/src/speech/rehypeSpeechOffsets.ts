import type { Element, Root, RootContent } from "hast";

// Not `table`: each row is read as its own block.
const SPEECH_BLOCK_TAGS = new Set(["p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "pre"]);

/** Tags block elements with their markdown range so read aloud can find the block it reads. */
export function rehypeSpeechOffsets() {
  const visit = (node: Root | RootContent, offset: number) => {
    if (node.type === "element") {
      if (SPEECH_BLOCK_TAGS.has(node.tagName)) tag(node, offset);
      const { properties } = node;
      if (
        offset &&
        typeof properties.dataMathStart === "number" &&
        typeof properties.dataMathEnd === "number"
      ) {
        properties.dataMathStart += offset;
        properties.dataMathEnd += offset;
      }
    }
    if ("children" in node) for (const child of node.children) visit(child, offset);
  };
  return visit;
}

function tag(node: Element, offset: number) {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== undefined && end !== undefined)
    node.properties = {
      ...node.properties,
      dataSpeechStart: offset + start,
      dataSpeechEnd: offset + end,
    };
}
