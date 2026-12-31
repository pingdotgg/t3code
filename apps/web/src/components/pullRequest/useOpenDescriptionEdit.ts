import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  closeDescriptionEdit,
  closeSavedDescriptionEdit,
  openDescriptionEdit,
  openDescriptionEditAtom,
  type OpenDescriptionEdit,
} from "@t3tools/client-runtime/state/open-description-edits";
import { useContext, useState } from "react";

/** A description editor that comes back, still open, when its panel is mounted again. */
export function useOpenDescriptionEdit(scope: Parameters<typeof openDescriptionEditAtom>[0]) {
  const registry = useContext(RegistryContext);
  const edit = useAtomValue(openDescriptionEditAtom(scope));
  const [openedHere, setOpenedHere] = useState<OpenDescriptionEdit | null>(null);
  return {
    edit,
    /** An editor that comes back with its panel must not take focus from the composer. */
    autoFocus: edit !== null && edit === openedHere,
    open: (body: string) => setOpenedHere(openDescriptionEdit(registry, scope, body)),
    close: () => {
      if (edit !== null) closeDescriptionEdit(registry, edit);
    },
    closeSaved: (saved: string) => {
      if (edit !== null) closeSavedDescriptionEdit(registry, edit, saved);
    },
  };
}
