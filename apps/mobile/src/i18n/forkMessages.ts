import { getMessages, mSource, onLocaleChange, type M } from "gt-react-native";

let current: M | undefined;
let generation = 0;

function load() {
  const requested = ++generation;
  getMessages().then(
    (resolved) => {
      if (requested === generation) current = resolved;
    },
    () => {
      if (requested === generation) generation = 0;
    },
  );
}

onLocaleChange(load);

/**
 * Resolves a `msg()` message at call time for fork code outside React (alerts, stores,
 * notifications), which predates upstream's async `getMessages()`. It uses the last language whose
 * catalog loaded, and English until the first one has.
 */
export const m = ((message, values) => {
  if (generation === 0) load();
  return (current ?? mSource)(message, values);
}) as M;
