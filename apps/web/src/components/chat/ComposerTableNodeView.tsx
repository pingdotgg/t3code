import {
  NodeViewContent,
  NodeViewWrapper,
  useEditorState,
  type NodeViewProps,
} from "@tiptap/react";
import type { RootContent } from "hast";
import { useGT } from "gt-react";
import { createElement, type ReactNode } from "react";

import { markdownTree } from "~/markdown/wordsHast";
import { Button } from "~/components/ui/button";

const TABLE_TAGS = new Set([
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "p",
  "br",
  "strong",
  "em",
  "del",
  "code",
]);

function previewNode(node: RootContent, key: number): ReactNode {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return null;
  const children = node.children.map(previewNode);
  if (node.tagName === "a" || node.tagName === "img") {
    const href = node.properties.href ?? node.properties.src;
    const label = node.tagName === "img" ? String(node.properties.alt || "image") : children;
    return typeof href === "string" && /^https?:\/\//i.test(href) ? (
      <a key={key} href={href} target="_blank" rel="noopener noreferrer">
        {label}
      </a>
    ) : (
      <span key={key}>{label}</span>
    );
  }
  if (!TABLE_TAGS.has(node.tagName)) return <span key={key}>{children}</span>;
  return createElement(node.tagName, { key }, node.tagName === "br" ? undefined : children);
}

export function ComposerTableNodeView({ node, editor, getPos }: NodeViewProps) {
  const gt = useGT();
  const editing = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      const pos = getPos();
      const { $from } = current.state.selection;
      return (
        pos !== undefined && $from.parent.type.name === "composerTable" && $from.before() === pos
      );
    },
  });
  const tree = markdownTree(node.textContent);
  const setMode = (next: boolean) => {
    const pos = getPos();
    if (pos === undefined) return;
    if (next) editor.commands.focus(pos + 1);
    else {
      const after = pos + node.nodeSize;
      if (!editor.state.doc.resolve(after).nodeAfter) {
        editor.commands.insertContentAt(after, { type: "paragraph" });
      }
      editor.commands.focus(after + 1);
    }
  };
  return (
    <NodeViewWrapper className="my-2 overflow-hidden rounded-md border border-border">
      <div contentEditable={false} className="flex justify-end border-b border-border px-2 py-1">
        <Button
          variant="ghost"
          size="xs"
          disabled={!editor.isEditable}
          onClick={() => setMode(!editing)}
        >
          {editing ? gt("Preview") : gt("Edit")}
        </Button>
      </div>
      <div
        contentEditable={false}
        hidden={editing}
        className="overflow-x-auto p-2 whitespace-normal [&_table]:w-max [&_table]:min-w-full [&_table]:border-collapse [&_td]:max-w-80 [&_td]:min-w-24 [&_td]:border [&_td]:border-border [&_td]:p-2 [&_td]:align-top [&_th]:max-w-80 [&_th]:min-w-24 [&_th]:border [&_th]:border-border [&_th]:bg-muted/40 [&_th]:p-2 [&_th]:text-start [&_a]:text-primary [&_a]:underline"
      >
        {tree.children.map(previewNode)}
      </div>
      <pre hidden={!editing} className="overflow-x-auto p-2 font-mono text-xs whitespace-pre">
        <NodeViewContent<"code"> as="code" />
      </pre>
    </NodeViewWrapper>
  );
}
