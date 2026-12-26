import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { useEffect, useRef } from "react";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { showAlert } from "../../ui/uikit.ts";

/**
 * A form in a sheet of one page. The system reports a swipe and Back only once the sheet is gone,
 * so the form is held here: keeping it presents the sheet again as it was.
 */
export function sheetForm<Form>(label: string) {
  const atom = Atom.make<{ readonly id: number; readonly form: Form } | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(label),
  );
  let forms = 0;
  const read = (id: number) => {
    const current = appAtomRegistry.get(atom);
    return current?.id === id ? current.form : null;
  };
  const drop = (id: number) => {
    if (read(id) !== null) appAtomRegistry.set(atom, null);
  };
  return {
    atom,
    start: (form: Form) => appAtomRegistry.set(atom, { id: ++forms, form }),
    read,
    update: (id: number, change: (form: Form) => Form) => {
      const form = read(id);
      if (form !== null) appAtomRegistry.set(atom, { id, form: change(form) });
    },
    drop,
    /** Runs as the sheet leaves; `present` opens it again. */
    leave: async (id: number, changed: boolean, present: () => void) => {
      if (!changed || read(id) === null) {
        drop(id);
        return;
      }
      const choice = await showAlert(
        m(msg("Discard changes?")),
        m(msg("Your unsaved changes will be lost.")),
        [
          { title: m(msg("Keep editing")), style: "cancel" },
          { title: m(msg("Discard changes")), style: "destructive" },
        ],
      );
      if (choice === 1) drop(id);
      else if (read(id) !== null) present();
    },
  };
}

/** Closes the sheet once the form it opened with is saved or dropped. */
export function useCloseWithForm(hasForm: boolean): void {
  const navigation = useNavigation();
  const opened = useRef(false);
  useEffect(() => {
    if (hasForm) opened.current = true;
    else if (opened.current && navigation.isFocused()) navigation.goBack();
  }, [hasForm, navigation]);
}
