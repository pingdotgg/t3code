import type { Atom } from "effect/reactivity";
import { useState } from "react";

import { useAtomValueWhileVisible } from "../home/home-route-visibility";

/**
 * A retained pane reads its atom while shown, or while hidden until its first load lands, then
 * holds that value. Showing it again mounts the query, so stale data revalidates as on a remount.
 */
export function useRetainedPaneAtomValue<A>(
  atom: Atom.Atom<A>,
  options: {
    readonly visible: boolean;
    readonly shown: boolean;
    readonly loaded: (value: A) => boolean;
  },
): A {
  const [loadedOnce, setLoadedOnce] = useState(false);
  const value = useAtomValueWhileVisible(atom, options.visible && (options.shown || !loadedOnce));
  if (!loadedOnce && options.loaded(value)) setLoadedOnce(true);
  return value;
}
