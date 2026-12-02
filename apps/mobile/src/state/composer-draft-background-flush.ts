import { AppState } from "react-native";

import { flushComposerDrafts } from "./use-composer-drafts";

/**
 * Writes debounced draft edits the moment the app leaves the foreground: Android may kill a
 * backgrounded app before the debounce fires, and the last words typed must survive that.
 */
export function installComposerDraftBackgroundFlush(
  flush: () => Promise<void> = flushComposerDrafts,
): () => void {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") return;
    flush().catch((cause: unknown) => {
      console.warn(
        "[composer-drafts] could not save drafts when the app left the foreground",
        cause,
      );
    });
  });
  return () => subscription.remove();
}
