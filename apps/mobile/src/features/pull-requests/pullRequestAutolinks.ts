import { githubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import type { ReferenceAutolinker } from "@t3tools/client-runtime/pull-request-references";
import type { SourceControlDefinition } from "@t3tools/client-runtime/source-control-clients";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { splitLeadingBom } from "../../lib/markdownDocument";

type MarkdownNode = {
  readonly type: string;
  readonly position?:
    | {
        readonly start: { readonly offset?: number | undefined };
        readonly end: { readonly offset?: number | undefined };
      }
    | undefined;
  readonly children?: readonly MarkdownNode[] | undefined;
};

const parser = unified().use(remarkParse).use(remarkGfm);
const HTML_BLOCK_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
const UNLINKED_TYPES = new Set([
  "link",
  "linkReference",
  "image",
  "imageReference",
  "code",
  "inlineCode",
  "html",
  "definition",
]);

/**
 * Rewrites what `autolinks` finds in prose as links and GitHub's `:alias:` emoji as the emoji, and
 * drops `imageAttributes` lists and a leading BOM, which the native renderer would show as text.
 * Text is searched as written, escapes included. `sourceOffset` maps a result offset to `markdown`.
 */
export function nativePullRequestMarkdown(
  markdown: string,
  autolinks: ReferenceAutolinker | null,
  githubEmoji: boolean,
  imageAttributes?: SourceControlDefinition["imageAttributes"],
): { readonly markdown: string; readonly sourceOffset: (offset: number) => number } {
  const [bom, source] = splitLeadingBom(markdown);
  const unchanged = { markdown: source, sourceOffset: (offset: number) => bom.length + offset };
  const mayLink = autolinks !== null && (autolinks.candidate?.test(source) ?? true);
  const maySize = imageAttributes !== undefined && source.includes("{");
  if (!mayLink && !maySize && !(githubEmoji && /:[^:\s]+:/u.test(source))) return unchanged;
  const edits: { start: number; end: number; value: string }[] = [];
  let imageEnd: number | undefined;
  // In a reference label only attribute lists go: the label is also the definition's lookup key.
  const visit = (node: MarkdownNode, inLink: boolean, inReference = false) => {
    // Only a bracketed label is prose; an autolink's text is its destination.
    const labelled = source[node.position?.start.offset ?? -1] === "[";
    if ((node.type === "link" || node.type === "linkReference") && labelled && !inLink) {
      visitChildren(node, true, node.type === "linkReference");
      return;
    }
    if (node.type === "image" || node.type === "imageReference") {
      imageEnd = node.position?.end.offset;
    }
    if (UNLINKED_TYPES.has(node.type)) return;
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const text = source.slice(start, end);
      const found: { start: number; end: number; value: string }[] = [];
      const attributes = start === imageEnd ? imageAttributes?.(text) : null;
      if (attributes) found.push({ start, end: start + attributes.length, value: "" });
      for (const link of inLink ? [] : (autolinks?.(text) ?? [])) {
        found.push({
          start: start + link.index,
          end: start + link.index + link.text.length,
          value: `[${link.label}](${link.url})`,
        });
      }
      for (const alias of githubEmoji && !inReference ? githubEmojiAliases(text) : []) {
        // Keycap emoji start with `*`, which the native parser would read as emphasis.
        const value = alias.emoji.replaceAll("*", "\\*");
        found.push({
          start: start + alias.index,
          end: start + alias.index + alias.text.length,
          value,
        });
      }
      found.sort((left, right) => left.start - right.start);
      for (const edit of found) {
        if (edit.start >= (edits.at(-1)?.end ?? 0)) edits.push(edit);
      }
    } else visitChildren(node, inLink, inReference);
  };
  const visitChildren = (node: MarkdownNode, inLink: boolean, inReference: boolean) => {
    let protectedHtmlDepth = 0;
    for (const child of node.children ?? []) {
      if (child.type === "html" && !HTML_BLOCK_PARENTS.has(node.type)) {
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        const tag = start === undefined || end === undefined ? "" : source.slice(start, end);
        const match = /^<(\/)?(?:a|code|pre|script|style)(?=[\s>])/iu.exec(tag);
        if (match) {
          protectedHtmlDepth = Math.max(0, protectedHtmlDepth + (match[1] ? -1 : 1));
        }
      } else if (protectedHtmlDepth === 0) visit(child, inLink, inReference);
    }
  };
  visit(parser.parse(markdown), false);
  if (edits.length === 0) return unchanged;
  let rewritten = "";
  let cursor = 0;
  // Where each edit ends in the result, and how far `markdown` is ahead from there on.
  const shifts: { end: number; delta: number }[] = [];
  for (const edit of edits) {
    rewritten += source.slice(cursor, edit.start) + edit.value;
    cursor = edit.end;
    shifts.push({ end: rewritten.length, delta: bom.length + edit.end - rewritten.length });
  }
  rewritten += source.slice(cursor);
  return {
    markdown: rewritten,
    sourceOffset(offset) {
      let delta = bom.length;
      for (const shift of shifts) {
        if (shift.end > offset) break;
        delta = shift.delta;
      }
      return offset + delta;
    },
  };
}
