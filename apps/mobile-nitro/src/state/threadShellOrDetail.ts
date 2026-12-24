import { useAtomValue } from "@effect/atom-react";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadDetails, environmentThreadShells } from "./threads.ts";

const selectCheckoutAndLinks = (structure: ThreadStructure | null) =>
  structure && {
    projectId: structure.thread.projectId,
    branch: structure.thread.branch,
    pullRequests: structure.thread.pullRequests,
  };

const LISTED_THREAD_ATOM = Atom.make<ReturnType<typeof selectCheckoutAndLinks>>(null);

/**
 * The thread's shell row, and `thread`: that row, or the project, branch and links from the loaded
 * conversation when the lists leave the thread out, as they do an archived one.
 */
export function useThreadShellOrDetail(threadRef: ScopedThreadRef) {
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const detail = useAtomValue(
    shell === null
      ? environmentThreadDetails.structureValueAtom(threadRef, selectCheckoutAndLinks)
      : LISTED_THREAD_ATOM,
  );
  return { shell, thread: shell ?? detail };
}
