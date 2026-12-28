import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

export function mountThreadViewingFlag(
  registry: AtomRegistry.AtomRegistry,
  viewingAtom: Atom.Writable<boolean, boolean>,
  visible: boolean,
): () => void {
  const release = registry.mount(viewingAtom);
  registry.set(viewingAtom, visible);
  return release;
}

export function isAppActive(state: string): boolean {
  return state === "active";
}
