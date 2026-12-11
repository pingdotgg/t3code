import { toHtml } from "hast-util-to-html";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { cloneElement, isValidElement, memo, type DOMAttributes, type ReactElement } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

import type { highlightCodeToHast } from "../../lib/incrementalHighlighting";

type HighlightedRoot = ReturnType<typeof highlightCodeToHast>;
type HighlightedNode = HighlightedRoot["children"][number];
const runtime = { Fragment, jsx, jsxs };

type HighlightedElementNode = Extract<HighlightedNode, { type: "element" }>;

const elementShellCache = new WeakMap<
  HighlightedElementNode,
  ReactElement<DOMAttributes<HTMLElement>>
>();
const lineHtmlCache = new WeakMap<HighlightedElementNode, { readonly __html: string }>();

function elementShell(node: HighlightedElementNode) {
  const cached = elementShellCache.get(node);
  if (cached !== undefined) return cached;
  const element = toJsxRuntime({ ...node, children: [] }, runtime);
  if (!isValidElement<DOMAttributes<HTMLElement>>(element)) {
    throw new Error("Expected a highlighted code element");
  }
  elementShellCache.set(node, element);
  return element;
}

const HighlightedLine = memo(function HighlightedLine({ node }: { node: HighlightedNode }) {
  if (node.type !== "element") return toJsxRuntime(node, runtime);
  let html = lineHtmlCache.get(node);
  if (html === undefined) {
    html = { __html: toHtml({ type: "root", children: node.children }) };
    lineHtmlCache.set(node, html);
  }
  return cloneElement(elementShell(node), {
    dangerouslySetInnerHTML: html,
  });
});

/** Preserve completed lines' DOM to avoid reparsing unchanged tokens. */
export function HighlightedCodeLines({ root }: { root: HighlightedRoot }) {
  const pre = root.children[0];
  if (pre?.type !== "element" || pre.tagName !== "pre") return toJsxRuntime(root, runtime);
  const code = pre.children[0];
  if (code?.type !== "element" || code.tagName !== "code") return toJsxRuntime(root, runtime);
  return cloneElement(
    elementShell(pre),
    undefined,
    cloneElement(
      elementShell(code),
      undefined,
      code.children.map((node, index) => (
        // Appending tokens and lines preserves line positions.
        // oxlint-disable-next-line react/no-array-index-key
        <HighlightedLine key={index} node={node} />
      )),
    ),
  );
}
