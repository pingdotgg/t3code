import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  closeMarkdownEdit,
  closeSavedMarkdownEdit,
  openMarkdownEdit,
  openMarkdownEditAtom,
  type OpenMarkdownEdit,
} from "@t3tools/client-runtime/state/open-markdown-edits";
import { useContext, useState } from "react";

/** An editor that comes back, still open, when its panel is mounted again. */
export function useOpenMarkdownEdit(scope: Parameters<typeof openMarkdownEditAtom>[0]) {
  const registry = useContext(RegistryContext);
  const edit = useAtomValue(openMarkdownEditAtom(scope));
  const [openedHere, setOpenedHere] = useState<OpenMarkdownEdit | null>(null);
  return {
    edit,
    /** An editor that comes back with its panel must not take focus from the composer. */
    autoFocus: edit !== null && edit === openedHere,
    open: (body: string, commentId?: string) =>
      setOpenedHere(openMarkdownEdit(registry, scope, body, commentId)),
    close: () => {
      if (edit !== null) closeMarkdownEdit(registry, edit);
    },
    closeSaved: (saved: string) => {
      if (edit !== null) closeSavedMarkdownEdit(registry, edit, saved);
    },
  };
}
