import { useAtomValue } from "@effect/atom-react";
import { createThreadTitleAtoms } from "@t3tools/client-runtime/state/thread-title";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { environmentThreadShells } from "./threads";

const { titleAtom } = createThreadTitleAtoms({
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  threadTitles: orchestrationEnvironment.threadTitles,
});

/** A thread's live title, also when the thread list leaves it out. */
export function useThreadTitle(ref: ScopedThreadRef | null): string | null {
  return useAtomValue(titleAtom(ref));
}
