import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { useLayoutEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { showAlert } from "../../ui/uikit.ts";

/** Drafts of forms that closed while asking, for the form about to open in their place. */
const heldDrafts = new Map<string, unknown>();

/**
 * Asks before a form with changes closes. `hold` keeps its draft somewhere `reopen` finds it, for a
 * draft that other pages edit too; other forms use `useGuardedDraft`.
 */
export function useLeaveGuard(props: {
  readonly changed: boolean;
  readonly hold: () => void;
  /** Opens the form again, on the draft it closed with. */
  readonly reopen: () => void;
}) {
  const { changed } = props;
  const m = useMessages();
  const navigation = useNavigation();
  const leaving = useRef(false);
  const removed = useRef(false);
  useLayoutEffect(() => {
    removed.current = false;
    return () => {
      removed.current = true;
    };
  }, []);
  // Commits stop with the page, so these still hold its last draft once it has closed.
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  useLayoutEffect(() => {
    if (!changed) return;
    return navigation.addListener("beforeRemove", (event) => {
      if (leaving.current) return;
      const { action } = event.data;
      // A swipe or the system's Back is reported only once the sheet is gone, and putting it back
      // while the alert opens can fail. So the page closes, and Keep editing opens it again.
      const closed = action.type === "POP";
      if (!closed) event.preventDefault();
      void showAlert(m(msg("Discard changes?")), m(msg("Your unsaved changes will be lost.")), [
        { title: m(msg("Keep editing")), style: "cancel" },
        { title: m(msg("Discard changes")), style: "destructive" },
      ]).then((choice) => {
        if (choice === 1) {
          if (!closed) navigation.dispatch(action);
        } else if (closed) {
          latest.current.hold();
          latest.current.reopen();
        }
      });
    });
  }, [changed, m, navigation]);
  return {
    /** Opens the form again on its draft, if it was closed while a save that failed was running. */
    restore: () => {
      if (!removed.current) return;
      latest.current.hold();
      latest.current.reopen();
    },
    /** Closes the form without asking, once it is saved: right away, or on the way back to it. */
    leave: () => {
      leaving.current = true;
      if (navigation.isFocused()) {
        navigation.goBack();
        return;
      }
      const stop = navigation.addListener("focus", () => {
        stop();
        navigation.goBack();
      });
    },
  };
}

/** A form's draft, which leaving the form with changes asks about before it is lost. */
export function useGuardedDraft<T>(props: {
  readonly key: string;
  readonly initial: T;
  readonly changed: (draft: T) => boolean;
  /** Opens the form again, on the draft it closed with. */
  readonly reopen: () => void;
}) {
  const { key } = props;
  const [draft, setDraft] = useState<T>(() =>
    heldDrafts.has(key) ? (heldDrafts.get(key) as T) : props.initial,
  );
  useLayoutEffect(() => void heldDrafts.delete(key), [key]);
  const guard = useLeaveGuard({
    changed: props.changed(draft),
    hold: () => void heldDrafts.set(key, draft),
    reopen: props.reopen,
  });
  return { draft, setDraft, ...guard };
}
