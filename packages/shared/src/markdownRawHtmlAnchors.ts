interface RawHtmlAnchorNode {
  type?: string;
  value?: string;
  tagName?: string;
  identifier?: string;
  children?: RawHtmlAnchorNode[];
}

// Whole tags, attributes, and comments, so closing-anchor text inside them never counts as a tag.
const RAW_HTML_TAG_PATTERN =
  /<!--(?:>|->|[\s\S]*?(?:-->|$))|<\/?[A-Za-z](?:[^"'<>]|"[^"]*"|'[^']*')*>/g;

/**
 * Follows raw anchors the way the browser will: a bare `<a>` that never closes stays text, and
 * text inside any other open anchor already belongs to a link.
 */
export function scanRawHtmlAnchors(rawType: "raw" | "html") {
  return (tree: RawHtmlAnchorNode) => {
    let anchors: Array<RawHtmlAnchorNode | null> = [];
    const anchorAt = new Map<RawHtmlAnchorNode, RawHtmlAnchorNode | null>();
    const bare = new Set<RawHtmlAnchorNode>();
    const footnoteDefs = new Map<string, RawHtmlAnchorNode>();
    const footnoteOrder = new Set<string>();
    const collectFootnoteDefs = (node: RawHtmlAnchorNode) => {
      if (node.type === "footnoteDefinition" && typeof node.identifier === "string") {
        const id = node.identifier.toUpperCase();
        if (!footnoteDefs.has(id)) footnoteDefs.set(id, node);
      }
      node.children?.forEach(collectFootnoteDefs);
    };
    const collectFootnoteRefs = (node: RawHtmlAnchorNode) => {
      if (node.type === "footnoteDefinition") return;
      if (node.type === "footnoteReference" && typeof node.identifier === "string") {
        footnoteOrder.add(node.identifier.toUpperCase());
      }
      node.children?.forEach(collectFootnoteRefs);
    };
    // A replacement anchor or link closes open anchors; unclosed bare ones stay text.
    const closeAnchors = () => {
      for (const anchor of anchors.splice(0)) if (anchor) bare.add(anchor);
    };
    let rawTextTag: string | undefined;
    // The anchor text here sits in: `null` for an attributed one, `undefined` for none.
    const enclosing = (): RawHtmlAnchorNode | null | undefined =>
      anchors.length > 0
        ? anchors[0] === null
          ? null
          : anchors.at(-1)!
        : scopes.at(-1)?.enclosing;
    // SVG, MathML and template content keep their own anchors, which never close one around them.
    const scopes: Array<{
      tag: string;
      outer: typeof anchors;
      enclosing: ReturnType<typeof enclosing>;
    }> = [];
    const openScopes = new Map<string, number>();
    const leaveScope = () => {
      closeAnchors();
      const scope = scopes.pop()!;
      openScopes.set(scope.tag, openScopes.get(scope.tag)! - 1);
      anchors = scope.outer;
    };
    // A block's end leaves them, as `</p>` leaves foreign content.
    const leaveScopes = () => {
      while (scopes.length > 0) leaveScope();
    };
    const visit = (node: RawHtmlAnchorNode) => {
      if (rawType === "html" && node.type === "footnoteDefinition") return;
      const block =
        node.type === "paragraph" ||
        node.type === "heading" ||
        node.type === "tableCell" ||
        /^(?:p|h[1-6]|t[dh])$/.test(node.tagName ?? "");
      if (block) leaveScopes();
      if (node.type === rawType && typeof node.value === "string") {
        const tags = new RegExp(RAW_HTML_TAG_PATTERN);
        let offset = 0;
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
          } else if (opening && /^(?:svg|math|template)$/.test(opening)) {
            if (tag.endsWith("/>")) continue;
            scopes.push({ tag: opening, outer: anchors, enclosing: enclosing() });
            openScopes.set(opening, (openScopes.get(opening) ?? 0) + 1);
            anchors = [];
          } else if (closing && openScopes.get(closing)) {
            while (scopes.at(-1)!.tag !== closing) leaveScope();
            leaveScope();
          } else if (opening === "a") {
            const isBare = node.value === tag && /^<a\s*\/?>$/i.test(tag);
            if (!isBare || anchors[0] !== null) closeAnchors();
            anchors.push(isBare ? node : null);
          } else if (closing === "a") {
            if (anchors.pop()) closeAnchors();
          }
        }
      } else if (rawType === "html" && node.type === "text") {
        const anchor = rawTextTag ? null : enclosing();
        if (anchor !== undefined) anchorAt.set(node, anchor);
      }
      // Markdown links render as anchors: they close raw ones, including any opened in their label.
      // The linker skips their labels.
      const link =
        node.type === "link" ||
        node.type === "linkReference" ||
        node.type === "footnoteReference" ||
        node.tagName === "a";
      if (link && !rawTextTag) closeAnchors();
      if (link && rawType === "html") {
        collectFootnoteRefs(node);
        return;
      }
      node.children?.forEach(visit);
      if (link && !rawTextTag) closeAnchors();
      if (block) {
        leaveScopes();
        // The chat renderers end anchors with their block too, so the next block's text is prose.
        if (!rawTextTag) closeAnchors();
      }
    };

    if (rawType === "html") {
      // mdast-util-to-hast renders referenced footnotes at the end in first-reference order,
      // appending backref anchors that close open anchors inside each definition.
      collectFootnoteDefs(tree);
      visit(tree);
      for (const id of footnoteOrder) {
        const definition = footnoteDefs.get(id);
        if (!definition) continue;
        definition.children?.forEach(visit);
        if (!rawTextTag) closeAnchors();
      }
    } else {
      visit(tree);
    }
    leaveScopes();
    closeAnchors();
    return {
      bare,
      insideAnchor: (node: RawHtmlAnchorNode) =>
        anchorAt.has(node) && !bare.has(anchorAt.get(node)!),
    };
  };
}
