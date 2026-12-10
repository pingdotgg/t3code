type HastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

// Closing curly quotes and guillemets, as German writes „…“ and »…«, and the Arabic-script
// comma, semicolon, question mark and full stop.
const LEADING_PUNCTUATION =
  /^[.,:;!?…)\]}"'‘’“”‹›«»、。，．：；！？）］｝〕〉》」』】〙〗〛｠〞〟｡｣､،؛؟۔]+/;

// Only an emphasis holding nothing but the chip, as in `**[a.ts](a.ts)**:`: the group is nowrap,
// so a longer emphasised phrase would lose every wrap point inside it.
const endsInChip = (node: HastNode | undefined): boolean =>
  node?.tagName === "a" ||
  node?.tagName === "code" ||
  ((node?.tagName === "strong" || node?.tagName === "em" || node?.tagName === "del") &&
    node.children?.length === 1 &&
    endsInChip(node.children[0]));

// Browsers allow a wrap after inline-flex chips even before punctuation.
export function rehypeChipPunctuation() {
  const visit = (node: HastNode): void => {
    if (node.tagName === "pre" || !node.children) return;
    const children: HastNode[] = [];
    for (const child of node.children) {
      visit(child);
      const previous = children.at(-1);
      const punctuation =
        child.type === "text" && endsInChip(previous)
          ? LEADING_PUNCTUATION.exec(child.value ?? "")?.[0]
          : undefined;
      if (!previous || !punctuation) {
        children.push(child);
        continue;
      }
      children[children.length - 1] = {
        type: "element",
        tagName: "span",
        properties: {
          className: ["has-[[data-slot=context-chip-label]]:whitespace-nowrap"],
        },
        children: [previous, { type: "text", value: punctuation }],
      };
      const rest = (child.value ?? "").slice(punctuation.length);
      if (rest) children.push({ ...child, value: rest });
    }
    node.children = children;
  };
  return visit;
}
