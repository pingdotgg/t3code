import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom } from "effect/reactivity";

import { environmentThreadShells } from "~/state/threads";

const NO_THREAD_SHELLS = Atom.make<ReadonlyArray<EnvironmentThreadShell>>(Object.freeze([]));

/** Every thread shell of every environment; T3 Code's own copy of this went when it lost its callers. */
export function useThreadShells(enabled = true): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(enabled ? environmentThreadShells.threadShellsAtom : NO_THREAD_SHELLS);
}
