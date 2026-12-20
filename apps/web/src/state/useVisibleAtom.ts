import { RegistryContext } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { createContext, use, useEffect } from "react";

import { HiddenThreadContext } from "../components/chat/backgroundThread";

export const ThreadShowContext = createContext<Set<() => void> | null>(null);

// The slot is visible a frame before React catches up. Start the read on
// that first frame and hand it to the visible component on the next commit.
export function useReadOnThreadShow(atom: Atom.Atom<unknown> | null) {
  const onShow = use(ThreadShowContext);
  const registry = use(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the read with the slot until React takes over the subscription
  useEffect(() => {
    if (!onShow || !atom) return;
    let release: (() => void) | undefined;
    const start = () => {
      if (!release) release = registry.mount(atom);
    };
    onShow.add(start);
    return () => {
      onShow.delete(start);
      release?.();
    };
  }, [onShow, atom, registry]);
}

// One read-only atom per cached result. A new result replaces it without
// retaining earlier responses or mounting the query that produced it.
const snapshots = new WeakMap<
  Atom.Atom<unknown>,
  { value: unknown; snapshot: Atom.Atom<unknown> }
>();

// Both reading and mounting a query can start a request. A prepared chat may
// paint the last answer, but only the visible chat should start a new read.
export function useVisibleAtom<A>(atom: Atom.Atom<A> | null, idle: Atom.Atom<A>): Atom.Atom<A> {
  const hidden = use(HiddenThreadContext);
  const registry = use(RegistryContext);
  if (atom === null) return idle;
  if (!hidden) return atom;
  const cached: Option.Option<A> | undefined = registry.getNodes().get(atom)?.valueOption();
  if (!cached || Option.isNone(cached)) return idle;
  const previous = snapshots.get(atom);
  if (previous && Object.is(previous.value, cached.value)) return previous.snapshot as Atom.Atom<A>;
  const snapshot = Atom.readable(() => cached.value);
  snapshots.set(atom, { value: cached.value, snapshot });
  return snapshot;
}
