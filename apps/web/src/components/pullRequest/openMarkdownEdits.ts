import { useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

interface OpenMarkdownEdit {
  /** The body the editor opened from. */
  readonly body: string;
  /** Which of the comments sharing a key is open. */
  readonly commentId?: string | undefined;
  /** Absent until something is typed. */
  readonly text?: string;
}

// Session-only: switching right-panel tabs or threads unmounts the panel, and an open editor comes back as typed.
export const useOpenMarkdownEdits = create<Readonly<Record<string, OpenMarkdownEdit>>>(() => ({}));

function closeMarkdownEdit(key: string) {
  const { [key]: _closed, ...rest } = useOpenMarkdownEdits.getState();
  useOpenMarkdownEdits.setState(rest, true);
}

export function readMarkdownEditText(key: string): string | undefined {
  return useOpenMarkdownEdits.getState()[key]?.text;
}

export function keepMarkdownEditText(key: string, text: string) {
  const edit = useOpenMarkdownEdits.getState()[key];
  if (edit) useOpenMarkdownEdits.setState({ [key]: { ...edit, text } });
}

export function useOpenMarkdownEdit(key: string) {
  // Leaves the text out, so typing does not render the panel around the editor.
  const { body, commentId } = useOpenMarkdownEdits(
    useShallow((edits) => ({ body: edits[key]?.body, commentId: edits[key]?.commentId })),
  );
  const [openedKey, setOpenedKey] = useState<string | null>(null);
  return {
    /** Null while closed. */
    body: body ?? null,
    commentId: commentId ?? null,
    /** An editor that comes back with its panel must not take focus from the composer. */
    autoFocus: openedKey === key,
    open: (from: string, id?: string) => {
      setOpenedKey(key);
      useOpenMarkdownEdits.setState({ [key]: { body: from, commentId: id } });
    },
    close: () => closeMarkdownEdit(key),
    /** Text typed since the save, in a panel that came back meanwhile, was not saved and stays. */
    closeSaved: (saved: string, id?: string) => {
      const edit = useOpenMarkdownEdits.getState()[key];
      if (edit?.commentId === id && (edit?.text === undefined || edit.text === saved)) {
        closeMarkdownEdit(key);
      }
    },
  };
}
