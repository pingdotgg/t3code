import { useGT } from "gt-react";
import { useEditorState } from "@tiptap/react";
import { TextSelection } from "@tiptap/pm/state";
import { MessagesSquareIcon } from "lucide-react";
import {
  useContext,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  SpaceEditorWrapperContext,
  editorCapabilities,
  fromNestedEditor,
  placeAt,
  selectedBlock,
  type SpaceEditorParts,
} from "./spaceEditorSupport";
import type { SpaceMentionController } from "./mentions";
import { SpacePageGlyph } from "./SpacePageGlyph";
import { useSpaceMentionRows, type SpaceMentionRow } from "./useSpaceMentionRows";

const MENTION_QUERY_LIMIT = 60;

/** The `@` before the caret, at the start of a word, and what has been typed after it. */
function mentionMatch(state: SpaceEditorParts["editor"]["state"]) {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.name === "code") return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "￼");
  const match = new RegExp(`(?:^|\\s)@([^@\\n\\ufffc]{0,${MENTION_QUERY_LIMIT}})$`).exec(before);
  return match ? { from: $from.pos - match[1]!.length - 1, query: match[1]! } : null;
}

/**
 * Typing `@` at the start of a word offers pages, blocks and sessions to mention. The picker is a
 * listbox the editor keeps focus beside: arrows move, Enter inserts, Escape or a space with no
 * match closes it.
 */
export function SpaceMentionLayer({
  editor,
  adapter,
  bridge,
  editable,
  mentions,
  current,
  children,
}: SpaceEditorParts & {
  readonly mentions: SpaceMentionController | null | undefined;
  readonly current: () => boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const wrapper = useContext(SpaceEditorWrapperContext);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [chosen, setChosen] = useState({ key: "", index: 0 });
  const match = useEditorState({
    editor,
    selector: ({ editor }) => {
      const state = editor.state;
      if (!mentions || !editorCapabilities(bridge, editable, false).writable) return null;
      const found = mentionMatch(state);
      if (!found || !adapter.mentionRange(state) || !mentions.supported()) return null;
      const at = placeAt(editor, wrapper, state.selection.from, 288);
      return {
        ...found,
        key: `${selectedBlock(state)?.id}:${found.from}`,
        menu: at ? { left: at.left, top: at.bottom + 4 } : null,
      };
    },
  });
  const active = !!match && dismissed !== match.key;
  const { rows, pending } = useSpaceMentionRows(mentions, active ? match.query : null);
  const listKey = `${match?.key}:${match?.query}`;
  const index = chosen.key === listKey ? Math.min(chosen.index, rows.length - 1) : 0;
  const menu = active && rows.length > 0 ? match.menu : null;
  const insert = (row: SpaceMentionRow) => {
    if (!match || !mentions || !bridge || editor.isDestroyed) return;
    const caret = editor.state.selection.from;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, match.from, caret)),
    );
    const selection = bridge.mentionInsertion(
      () => editor.state,
      editor.view.dispatch,
      () => !editor.isDestroyed && current(),
    );
    const inserted = row.thread
      ? mentions.insertThread(row.thread, selection)
      : row.hit
        ? mentions.insertHit(row.hit, selection)
        : false;
    if (!inserted && !editor.isDestroyed)
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, Math.min(caret, editor.state.doc.content.size)),
        ),
      );
    editor.view.focus();
  };
  const onKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (fromNestedEditor(event)) return;
    if (event.key === "@") setDismissed(null);
    if (!menu || !match || event.nativeEvent.isComposing) return;
    const step = (delta: number) =>
      setChosen({ key: listKey, index: (index + delta + rows.length) % rows.length });
    if (event.key === "ArrowDown") step(1);
    else if (event.key === "ArrowUp") step(-1);
    else if (event.key === "Enter" || event.key === "Tab") insert(rows[index]!);
    else if (event.key === "Escape") setDismissed(match.key);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  // A space the picker cannot use ends the mention attempt instead of leaving a stale list open.
  if (active && match.query.endsWith(" ") && rows.length === 0 && !pending) {
    setDismissed(match.key);
  }
  return (
    <div
      className="contents"
      onKeyDownCapture={onKey}
      onBlur={(event) => {
        if (fromNestedEditor(event)) return;
        if (match && !event.currentTarget.contains(event.relatedTarget)) setDismissed(match.key);
      }}
    >
      {children}
      {menu ? (
        <div
          role="listbox"
          aria-label={gt`Mention a page, block or session`}
          className="absolute z-20 max-h-72 w-72 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg"
          style={menu}
          onMouseDown={(event) => event.preventDefault()}
        >
          {rows.map((row, position) => (
            <button
              key={row.key}
              type="button"
              role="option"
              aria-selected={position === index}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm aria-selected:bg-accent"
              onClick={() => insert(row)}
            >
              {row.kind === "thread" ? (
                <MessagesSquareIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <SpacePageGlyph icon={row.icon} className="size-4 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate">{row.title}</span>
                <span className="block truncate text-xs text-muted-foreground">{row.detail}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
