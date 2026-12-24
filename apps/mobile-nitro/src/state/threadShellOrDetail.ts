import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useOptionalAtomValue } from "./optionalAtom.ts";
import { environmentThreadDetails } from "./threads.ts";

// Null until the thread is archived, so a thread that is only missing its row re-renders nothing.
const selectCheckoutAndLinks = (structure: ThreadStructure | null) =>
  structure === null || structure.thread.archivedAt === null
    ? null
    : {
        projectId: structure.thread.projectId,
        branch: structure.thread.branch,
        pullRequests: structure.thread.pullRequests,
      };

/**
 * The thread's shell row, or the project, branch and links from the loaded conversation of an
 * archived thread, which the lists leave out.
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
