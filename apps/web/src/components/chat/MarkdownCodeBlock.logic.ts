import { Children, isValidElement, type ReactNode } from "react";
import type { Element } from "hast";
import { fenceOpeningLine, restoreFenceMetaWindowsPaths } from "@t3tools/shared/markdownFenceTitle";

import type { DiffThemeName } from "../../lib/diffRendering";

const CODE_FENCE_LANGUAGE_REGEX = /(?:^|\s)language-([^\s]+)/;

/** The fence's own language, which the block's label names. */
export function extractFenceLanguage(className: string | undefined): string {
  const match = className?.match(CODE_FENCE_LANGUAGE_REGEX);
  return match?.[1] ?? "text";
}

/** The languages whose highlighter colors index.css overrides with the inherited one. */
export function isPlainTextFence(language: string): boolean {
  return /^(?:text|txt|plain|plaintext)$/i.test(language);
}

export function highlighterLanguageOf(language: string): string {
  const normalized = language.toLowerCase();
  // Shiki doesn't bundle a gitignore grammar; ini is a close match.
  return normalized === "gitignore" ? "ini" : normalized;
}

export function extractPreCodeMeta(node: unknown, text: string): string | undefined {
  const pre = node as
    | {
        position?: Element["position"];
        children?: Array<{
          type?: string;
          tagName?: string;
          data?: { meta?: unknown };
          properties?: { dataCodeMeta?: unknown };
        }>;
      }
    | undefined;
  const codeNode = pre?.children?.find(
    (child) => child?.type === "element" && child.tagName === "code",
  );
  const meta = codeNode?.properties?.dataCodeMeta ?? codeNode?.data?.meta;
  if (typeof meta !== "string" || meta.trim().length === 0) return undefined;
  const start = pre?.position?.start.offset;
  if (start === undefined) return meta.trim();
  return restoreFenceMetaWindowsPaths(meta.trim(), fenceOpeningLine(text, start));
}

function lineBreakCount(text: string) {
  const breaks = /\r\n?|\n/g;
  let count = 0;
  while (breaks.test(text)) count++;
  return count;
}

export function isClosedCodeFence(node: Element | undefined, text: string, code: string): boolean {
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  if (start === undefined || end === undefined) return false;
  const source = text.slice(start, end);
  const opening = /^(?:`{3,}|~{3,})/.exec(source)?.[0];
  // One class for the blockquote prefix: nested quantifiers here backtrack
  // exponentially on code lines that start with many `> ` markers.
  // Only the last line is searched: this runs on every update of a streaming fence.
  const lastLine = source.slice(source.lastIndexOf("\n") + 1);
  const closingMatch = /(?:^|\r)([ \t>]*)(`{3,}|~{3,})[ \t\r]*$/.exec(lastLine);
  const closing = closingMatch?.[2];
  let lineStart = start;
  while (lineStart > 0 && text[lineStart - 1] !== "\n" && text[lineStart - 1] !== "\r") {
    lineStart--;
  }
  // A closer must sit at the opener's blockquote depth; a shallower fence opens the next block.
  const quoteDepth = (prefix: string) => prefix.replace(/[^>]/g, "").length;
  return (
    opening !== undefined &&
    closing !== undefined &&
    quoteDepth(closingMatch?.[1] ?? "") === quoteDepth(text.slice(lineStart, start)) &&
    opening[0] === closing[0] &&
    closing.length >= opening.length &&
    // Only a real closer is omitted from parsed code. A CRLF stream cut after
    // CR must not count as an extra source line.
    lineBreakCount(source.replace(/\r$/, "")) > lineBreakCount(code)
  );
}

// Raw HTML code breaks its lines with <br>; only code blocks pass "\n" for it.
export function nodeToPlainText(node: ReactNode, brText = ""): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child) => nodeToPlainText(child, brText)).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return node.type === "br" ? brText : nodeToPlainText(node.props.children, brText);
  }
  return "";
}

export function extractCodeBlock(
  children: ReactNode,
): { className: string | undefined; code: string } | null {
  const childNodes = Children.toArray(children);
  if (childNodes.length !== 1) {
    return null;
  }

  const onlyChild = childNodes[0];
  if (
    !isValidElement<{ className?: string; children?: ReactNode; node?: { tagName?: string } }>(
      onlyChild,
    )
  ) {
    return null;
  }
  // With a custom `code` component the child's type is that component, not
  // the "code" tag — the hast node the renderer passes still names it.
  if (onlyChild.type !== "code" && onlyChild.props.node?.tagName !== "code") {
    return null;
  }

  return {
    className: onlyChild.props.className,
    code: nodeToPlainText(onlyChild.props.children, "\n"),
  };
}

// The key holds the code itself: a hash would let two different blocks share
// highlighted HTML. The length prefix keeps a language with ":" unambiguous.
export function createHighlightCacheKey(
  code: string,
  language: string,
  themeName: DiffThemeName,
): string {
  return `${language.length}:${language}:${themeName}:${code}`;
}

/** Approximate UTF-16 bytes for a cache entry, counting its key, which holds the code. */
export function estimateHighlightedSize(html: string, cacheKey: string): number {
  return (cacheKey.length + html.length) * 2;
}
