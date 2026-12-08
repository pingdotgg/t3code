type HastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const WRAP_ATTRIBUTE = "dataMarkdownWrapAnywhere";
// Matches MarkdownExternalLink.tsx so short labels and code such as `fix/table` stay whole.
const LONG_TOKEN_LENGTH = 16;
// Replaces the removed 24rem cell cap for long opaque tokens (hashes, base64/JWT) without breaking German compounds.
const OPAQUE_TOKEN_LENGTH = 48;
const HEX_HASH = /^[0-9a-f]{32,}$/i;
// Path separators, underscores, Rust/C++ `::`, or an internal dot (excludes trailing sentence periods).
const PATH_CHARACTER = /[\\/_]|::|\.(?=[^\s.,:;!?)\]}"'’”])/;
const NON_WHITESPACE = /\S+/g;
// Split plain text on CJK scripts/punctuation too, since they already break naturally between characters.
const PLAIN_TEXT_TOKEN =
  /[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF00-\uFFEF]+/gu;
// External web links (MarkdownExternalLinkContent) and PR autolinks rely on direct text children via plainHastText.
const EXTERNAL_WEB_HREF = /^(?:https?:\/\/|\/\/)[^/\s]/i;

function isSelfWrappingLink(node: HastNode): boolean {
  if (node.properties?.dataPullRequestAutolink !== undefined) return true;
  const href = typeof node.properties?.href === "string" ? node.properties.href : "";
  return EXTERNAL_WEB_HREF.test(href);
}

function wrapper(value: string): HastNode {
  return {
    type: "element",
    tagName: "span",
    properties: { [WRAP_ATTRIBUTE]: "" },
    children: [{ type: "text", value }],
  };
}

function wrapLongTokens(value: string, pathOnly: boolean): HastNode[] | null {
  if (value.length <= LONG_TOKEN_LENGTH) return null;
  const children: HastNode[] = [];
  let offset = 0;
  for (const match of value.matchAll(pathOnly ? PLAIN_TEXT_TOKEN : NON_WHITESPACE)) {
    const token = match[0];
    if (token.length <= LONG_TOKEN_LENGTH) continue;
    if (
      pathOnly &&
      token.length <= OPAQUE_TOKEN_LENGTH &&
      !PATH_CHARACTER.test(token) &&
      !HEX_HASH.test(token)
    ) {
      continue;
    }
    if (match.index > offset) {
      children.push({ type: "text", value: value.slice(offset, match.index) });
    }
    children.push(wrapper(token));
    offset = match.index + token.length;
  }
  if (children.length === 0) return null;
  if (offset < value.length) {
    children.push({ type: "text", value: value.slice(offset) });
  }
  return children;
}

/**
 * Marks long inline-code tokens and path-like or opaque plain-text tokens inside table cells with
 * `data-markdown-wrap-anywhere` so they cannot inflate a column's min-content width and
 * starve adjacent prose columns.
 */
export function rehypeWrapLongTableTokens() {
  const visit = (node: HastNode, inCell: boolean, inInlineCode: boolean): void => {
    if (node.type !== "root" && node.type !== "element") return;
    const children = node.children;
    if (children === undefined) return;
    const tag = node.tagName;
    if (
      (tag === "a" && isSelfWrappingLink(node)) ||
      tag === "pre" ||
      tag === "svg" ||
      node.properties?.[WRAP_ATTRIBUTE] !== undefined ||
      node.properties?.dataMarkdownMath !== undefined
    ) {
      return;
    }
    const childCell = inCell || tag === "th" || tag === "td";
    const childInlineCode =
      inInlineCode ||
      (childCell && tag === "code" && node.properties?.dataInlineCode !== undefined);

    let rebuilt: HastNode[] | undefined;
    for (let index = 0; index < children.length; index++) {
      const child = children[index]!;
      if (child.type === "text") {
        if (childCell) {
          const parts = wrapLongTokens(child.value ?? "", !childInlineCode);
          if (parts !== null) {
            rebuilt ??= children.slice(0, index);
            rebuilt.push(...parts);
            continue;
          }
        }
        rebuilt?.push(child);
        continue;
      }
      if (child.type === "element") visit(child, childCell, childInlineCode);
      rebuilt?.push(child);
    }
    if (rebuilt !== undefined) node.children = rebuilt;
  };
  return (tree: HastNode) => visit(tree, false, false);
}
