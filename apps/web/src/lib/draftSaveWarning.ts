import { getMessages, msg } from "gt-react";

/** Tells the user that the browser refused to store a draft, so a reload would lose it. */
export function warnDraftNotSaved() {
  // A static import closes a cycle through lib/utils that stops the app from starting.
  void Promise.all([getMessages(), import("../components/ui/toast")]).then(
    ([m, { toastManager }]) =>
      toastManager.add({
        type: "error",
        title: m(msg("Draft not saved")),
        description: m(
          msg("Storage may be full. Copy your text before you reload or close T3 Code."),
        ),
        timeout: 0,
      }),
  );
}
