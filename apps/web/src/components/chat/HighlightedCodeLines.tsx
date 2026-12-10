import { toHtml } from "hast-util-to-html";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { cloneElement, isValidElement, memo, type DOMAttributes } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

import type { highlightCodeToHast } from "../../lib/incrementalHighlighting";

type HighlightedRoot = ReturnType<typeof highlightCodeToHast>;
type HighlightedNode = HighlightedRoot["children"][number];
const runtime = { Fragment, jsx, jsxs };

function elementShell(node: Extract<HighlightedNode, { type: "element" }>) {
  const element = toJsxRuntime({ ...node, children: [] }, runtime);
  if (!isValidElement<DOMAttributes<HTMLElement>>(element)) {
    throw new Error("Expected a highlighted code element");
  }
  return element;
}

const HighlightedLine = memo(function HighlightedLine({ node }: { node: HighlightedNode }) {
  if (node.type !== "element") return toJsxRuntime(node, runtime);
  return cloneElement(elementShell(node), {
    dangerouslySetInnerHTML: { __html: toHtml({ type: "root", children: node.children }) },
  });
});

/** Preserve completed lines' DOM to avoid reparsing unchanged tokens. */
export function HighlightedCodeLines({
  root,
  trailingCode = "",
}: {
  root: HighlightedRoot;
  trailingCode?: string | undefined;
}) {
  const trailing = trailingCode.length > 0 ? trailingCode : null;
  const pre = root.children[0];
  if (pre?.type !== "element" || pre.tagName !== "pre") {
    return trailing === null ? (
      toJsxRuntime(root, runtime)
    ) : (
      <>
        {toJsxRuntime(root, runtime)}
        {trailing}
      </>
    );
  }
  const code = pre.children[0];
  if (code?.type !== "element" || code.tagName !== "code") {
    return trailing === null ? (
      toJsxRuntime(root, runtime)
    ) : (
      <>
        {toJsxRuntime(root, runtime)}
        {trailing}
      </>
    );
  }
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
      trailing,
    ),
  );
}
