import { getMessages, type M, mSource, onLocaleChange } from "gt-react";

let resolver: M | null = null;

function load(): void {
  void getMessages().then(
    (messages) => {
      resolver = messages;
    },
    // Before GT starts, as in unit tests, text stays in English.
    () => undefined,
  );
}

load();
onLocaleChange(load);

/**
 * Resolves a `msg()` in the language on screen, for T4 code outside React such as toasts.
 * Components use `useMessages()`, so they render again when the language changes.
 */
export const m = ((message, values) => (resolver ?? mSource)(message, values)) as M;
