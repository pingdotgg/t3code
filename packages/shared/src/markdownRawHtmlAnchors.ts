interface RawHtmlAnchorNode {
  type?: string;
  value?: string;
  tagName?: string;
  children?: RawHtmlAnchorNode[];
}

// Whole tags, attributes, and comments, so closing-anchor text inside them never counts as a tag.
// `<!-->` and `<!--->` are whole comments, as an HTML parser reads them.
const RAW_HTML_TAG_PATTERN =
  /<!--(?:-?>|[\s\S]*?(?:-->|$))|<\/?[A-Za-z](?:[^"'<>]|"[^"]*"|'[^']*')*>/g;

/**
 * Follows raw anchors the way the browser will: a bare `<a>` that never closes stays text, and
 * text inside any other open anchor already belongs to a link.
 */
export function scanRawHtmlAnchors(rawType: "raw" | "html") {
  return (tree: RawHtmlAnchorNode) => {
    const anchors: Array<RawHtmlAnchorNode | null> = [];
    const anchorAt = new Map<RawHtmlAnchorNode, RawHtmlAnchorNode | null>();
    // A bare `<a>` opened in an attributed anchor closes it only if the bare one closes too.
    const nested = new Set<RawHtmlAnchorNode>();
    const bare = new Set<RawHtmlAnchorNode>();
    // An attributed anchor closes the open attributed one; bare anchors inside it stay text.
    const closeAttributed = () => {
      const outer = anchors.lastIndexOf(null);
      if (outer < 0) return;
      for (const anchor of anchors.splice(outer)) if (anchor) bare.add(anchor);
    };
    let rawTextTag: string | undefined;
    // The anchor text sits in: `null` for an attributed one or raw text, `undefined` for none.
    const enclosing = () => (rawTextTag || anchors.includes(null) ? null : anchors.at(-1));
    // Per HTML node, the anchor its text sits in from each offset on.
    const runsAt = new Map<
      RawHtmlAnchorNode,
      Array<{ offset: number; anchor: (typeof anchors)[0] | undefined }>
    >();
    const visit = (node: RawHtmlAnchorNode) => {
      if (node.type === rawType && typeof node.value === "string") {
        const tags = new RegExp(RAW_HTML_TAG_PATTERN);
        let offset = 0;
        const runs = rawType === "html" ? [{ offset, anchor: enclosing() }] : undefined;
        if (runs) runsAt.set(node, runs);
        while (rawTextTag !== "plaintext") {
          // Raw text ends at its closing tag even inside comment-looking text.
          const matcher = rawTextTag ? new RegExp(`</${rawTextTag}\\s*>`, "gi") : tags;
          matcher.lastIndex = offset;
          const match = matcher.exec(node.value);
          if (!match) break;
          const [tag] = match;
          offset = matcher.lastIndex;
          if (rawTextTag) {
            rawTextTag = undefined;
            runs?.push({ offset, anchor: enclosing() });
            continue;
          }
          if (tag.startsWith("<!--")) continue;
          const closing = /^<\/([a-z]+)\s*>$/i.exec(tag)?.[1]?.toLowerCase();
          const opening = /^<([a-z]+)(?:\s|\/?>)/i.exec(tag)?.[1]?.toLowerCase();
          if (
            opening &&
            /^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|plaintext)$/.test(opening)
          ) {
            rawTextTag = opening;
          } else if (opening === "a") {
            const isBare = node.value === tag && /^<a\s*\/?>$/i.test(tag);
            if (!isBare) closeAttributed();
            else if (anchors.at(-1) === null) nested.add(node);
            anchors.push(isBare ? node : null);
          } else if (closing === "a") {
            const anchor = anchors.pop();
            if (anchor && nested.has(anchor)) anchors.pop();
          }
          runs?.push({ offset, anchor: enclosing() });
        }
      } else if (rawType === "html" && node.type === "text" && (rawTextTag || anchors.length > 0)) {
        anchorAt.set(node, enclosing()!);
      }
      // Markdown links render as anchors: they close raw ones, including any opened in their label.
      // The linker skips their labels.
      const link =
        node.type === "link" ||
        node.type === "linkReference" ||
        node.type === "footnoteReference" ||
        node.tagName === "a";
      if (link && !rawTextTag) closeAttributed();
      if (link && rawType === "html") return;
      node.children?.forEach(visit);
      if (link && !rawTextTag) closeAttributed();
    };

    visit(tree);
    for (const anchor of anchors) if (anchor) bare.add(anchor);
    return {
      bare,
      insideAnchor: (node: RawHtmlAnchorNode) =>
        anchorAt.has(node) && !bare.has(anchorAt.get(node)!),
      /** The same for text at `offset` in the value of an HTML node. */
      insideAnchorAt: (node: RawHtmlAnchorNode, offset: number) => {
        const anchor = runsAt.get(node)?.findLast((run) => run.offset <= offset)?.anchor;
        return anchor !== undefined && !bare.has(anchor!);
      },
    };
  };
}
