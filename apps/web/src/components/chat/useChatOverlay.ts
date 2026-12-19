import type { Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import { use } from "react";
import { HiddenThreadContext } from "./backgroundThread";

// A dialog portal lives outside its inert chat. Its last atom snapshot can
// still be open when the route resolves after the chat has paused.
export function useChatOverlay<T extends { readonly threadKey: string }>(
  atom: Atom.Atom<T | null>,
  threadKey: string | null,
) {
  const entry = useAtomValue(atom);
  return !use(HiddenThreadContext) && entry?.threadKey === threadKey ? entry : null;
}
