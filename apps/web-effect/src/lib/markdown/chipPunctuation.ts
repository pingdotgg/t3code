// apps/web markdownChipPunctuation. Closing curly quotes and guillemets, as German writes „…“
// and »…«.
const LEADING_PUNCTUATION =
  /^[.,:;!?…)\]}"'‘’“”‹›«»、。，．：；！？）］｝〕〉》」』】〙〗〛｠〞〟｡｣､]+/;

// Keyed on web-effect's file chip, which apps/web marks with its `context-chip-label` slot.
const NOWRAP_WITH_CHIP = "has-[.t3-chat-file-link]:whitespace-nowrap";

// Only an emphasis holding nothing but the chip, as in `**[a.ts](a.ts)**:`: the group is nowrap,
// so a longer emphasised phrase would lose every wrap point inside it.
const endsInChip = (node: ChildNode | null): node is Element =>
  node instanceof Element &&
  (node.tagName === "A" ||
    node.tagName === "CODE" ||
    ((node.tagName === "STRONG" || node.tagName === "EM" || node.tagName === "DEL") &&
      node.childNodes.length === 1 &&
      endsInChip(node.firstChild)));

/**
 * Browsers allow a wrap after inline-flex chips even before punctuation, so a link or inline
 * code and the punctuation right after it share a span that stops wrapping once it holds a chip.
 */
export function groupChipPunctuation(root: ParentNode): void {
  const texts: Array<Text> = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof Text && !node.parentElement?.closest("pre")) texts.push(node);
  }
  for (const text of texts) {
    const previous = text.previousSibling;
    if (!endsInChip(previous)) continue;
    const punctuation = LEADING_PUNCTUATION.exec(text.data)?.[0];
    if (punctuation === undefined) continue;
    const group = document.createElement("span");
    group.className = NOWRAP_WITH_CHIP;
    previous.replaceWith(group);
    group.append(previous, punctuation);
    const rest = text.data.slice(punctuation.length);
    if (rest.length > 0) text.data = rest;
    else text.remove();
  }
}
