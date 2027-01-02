import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { useLayoutEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { showAlert } from "../../ui/uikit.ts";

/** Asks before the page is left with changes. Returns a close that does not ask. */
export function useLeaveGuard(
  changed: boolean,
  /** Opens the page again with its changes, when it had closed before the question. */
  reopen: () => void,
): () => void {
  const m = useMessages();
  const navigation = useNavigation();
  const leaving = useRef(false);
  const latestReopen = useRef(reopen);
  useLayoutEffect(() => {
    latestReopen.current = reopen;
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
          latestReopen.current();
        }
      });
    });
  }, [changed, m, navigation]);
  return () => {
    leaving.current = true;
    if (navigation.isFocused()) {
      navigation.goBack();
      return;
    }
    const stop = navigation.addListener("focus", () => {
      stop();
      navigation.goBack();
    });
  };
}

/** Drafts of forms that closed while asking, for the form about to open in their place. */
const heldDrafts = new Map<string, unknown>();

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
  const removed = useRef(false);
  useLayoutEffect(() => {
    removed.current = false;
    return () => {
      removed.current = true;
    };
  }, []);
  const reopen = () => {
    heldDrafts.set(key, draft);
    props.reopen();
  };
  const leave = useLeaveGuard(props.changed(draft), reopen);
  return {
    draft,
    setDraft,
    /** Opens the form again on its draft, if it was closed while a save that failed was running. */
    restore: () => {
      if (removed.current) reopen();
    },
    /** Closes the form without asking, once it is saved: right away, or on the way back to it. */
    leave,
  };
}
