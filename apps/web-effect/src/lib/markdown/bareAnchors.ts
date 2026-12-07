const TAG =
  /<(\/?)([a-zA-Z][\w:-]*)((?:[\t\n\f\r ]+[^\t\n\f\r "'>/=]+(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\t\n\f\r "'=<>`]+))?)*)[\t\n\f\r ]*(\/?)>|<!--(?:-?>|[\s\S]*?-->)|<![^>]*>|<\?[\s\S]*?\?>/g;

const BARE_ANCHOR = /<a[\t\n\f\r ]*\/?>/i;

/**
 * apps/web's rehypePreserveBareAnchorPlaceholders on Words' HTML: an `<a>` with no attributes
 * that never closes, or that a later attributed `<a>` closes, is the text it was written as
 * (`From <A> to <B>`), instead of an anchor the HTML parser wraps the rest of the line in.
 */
export function preserveBareAnchorPlaceholders(html: string): string {
  if (!BARE_ANCHOR.test(html)) return html;
  type Bare = { readonly start: number; readonly nested: boolean };
  // `null` is an attributed anchor; `links` holds where they are, as apps/web's tokenizer.
  const anchors: Array<Bare | null> = [];
  const links: number[] = [];
  const literal: number[] = [];
  let svgDepth = 0;
  const popAnchor = () => {
    const anchor = anchors.pop();
    if (links.at(-1) === anchors.length) links.pop();
    return anchor;
  };
  for (const match of html.matchAll(TAG)) {
    const tagName = match[2]?.toLowerCase();
    if (!tagName) continue;
    if (match[1]) {
      if (tagName === "svg") svgDepth = Math.max(0, svgDepth - 1);
      if (tagName === "a" && popAnchor()?.nested) popAnchor();
      continue;
    }
    const inSvg = svgDepth > 0 || tagName === "svg";
    if (tagName === "svg" && match[4] !== "/") svgDepth++;
    if (tagName !== "a") continue;
    const attributed = Boolean(match[3]?.trim());
    const outer = !inSvg && attributed ? (links.pop() ?? -1) : -1;
    if (outer >= 0) {
      for (const anchor of anchors.splice(outer)) if (anchor) literal.push(anchor.start);
    }
    if (attributed) links.push(anchors.length);
    anchors.push(attributed ? null : { start: match.index, nested: anchors.at(-1) === null });
  }
  for (const anchor of anchors) if (anchor) literal.push(anchor.start);
  if (literal.length === 0) return html;
  literal.sort((a, b) => a - b);
  let out = "";
  let last = 0;
  for (const start of literal) {
    out += `${html.slice(last, start)}&lt;`;
    last = start + 1;
  }
  return out + html.slice(last);
}
