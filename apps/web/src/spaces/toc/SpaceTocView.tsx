import { T, useGT } from "gt-react";
import { NodeViewWrapper, useEditorState, type NodeViewProps } from "@tiptap/react";
import { TextSelection } from "@tiptap/pm/state";
import type { SpaceBlock } from "@t2code/contracts/spaces";

import { tocHeadingStart, tocHeadings } from "./tocHeadings";

const INDENT_REM = 1;

/** Lists the headings of the page being edited; nothing of it is stored beyond the block. */
export function SpaceTocView({ editor, node }: NodeViewProps) {
  const gt = useGT();
  const headings = useEditorState({
    editor,
    selector: ({ editor }) => tocHeadings(editor.state.doc),
  });
  const jump = (id: (typeof headings)[number]["id"]) => {
    const start = tocHeadingStart(editor.state.doc, id);
    if (start === null) return;
    editor.view.dispatch(
      editor.state.tr
        .setSelection(TextSelection.near(editor.state.doc.resolve(start)))
        .scrollIntoView(),
    );
    editor.view.focus();
  };
  return (
    <NodeViewWrapper
      data-space-block={(node.attrs.block as SpaceBlock).id}
      data-space-type="table_of_contents"
      contentEditable={false}
    >
      <nav aria-label={gt`Table of contents`} className="rounded-lg border px-3 py-2 text-sm">
        {headings.length === 0 ? (
          <p className="text-muted-foreground">
            <T>Add headings to see them here</T>
          </p>
        ) : (
          <ul className="space-y-0.5">
            {headings.map((heading) => (
              <li
                key={heading.id}
                style={{ paddingInlineStart: `${(heading.level - 1) * INDENT_REM}rem` }}
              >
                <button
                  type="button"
                  className="max-w-full truncate rounded px-1 text-start text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={() => jump(heading.id)}
                >
                  {heading.text}
                </button>
              </li>
            ))}
          </ul>
        )}
      </nav>
    </NodeViewWrapper>
  );
}
