import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useOptionalAtomValue } from "./optionalAtom.ts";
import { environmentThreadDetails } from "./threads.ts";

const selectCheckoutAndLinks = (structure: ThreadStructure | null) =>
  structure && {
    projectId: structure.thread.projectId,
    branch: structure.thread.branch,
    pullRequests: structure.thread.pullRequests,
  };

/**
 * The thread's shell row, or the project, branch and links from the loaded conversation when the
 * lists leave the thread out, as they do an archived one.
 */
export function useThreadShellOrDetail(
  threadRef: ScopedThreadRef,
  shell: EnvironmentThreadShell | null,
) {
  // Nothing more is read for a listed thread.
  const detail = useOptionalAtomValue(
    shell === null
      ? environmentThreadDetails.structureValueAtom(threadRef, selectCheckoutAndLinks)
      : null,
  );
  return shell ?? detail;
}
