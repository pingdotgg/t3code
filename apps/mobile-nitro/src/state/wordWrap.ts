import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";

import { preferencesAtom } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";

type WordWrapView = "diff" | "file" | "pull-request";

// Session-only, so a view's wrap choice survives leaving it and a restart returns to the preference.
const wordWrapAtom = Atom.make<Partial<Record<WordWrapView, boolean>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:word-wrap"),
);

/** apps/web's useWordWrap: a view's own choice, else the saved preference. */
export function useWordWrap(view: WordWrapView) {
  const defaultWordWrap = useAtomValue(preferencesAtom, (p) => p.codeWordBreak);
  const wordWrap = useAtomValue(wordWrapAtom, (choices) => choices[view]) ?? defaultWordWrap;
  const setWordWrap = (next: boolean) =>
    appAtomRegistry.update(wordWrapAtom, (choices) => ({ ...choices, [view]: next }));
  return [wordWrap, setWordWrap] as const;
}
