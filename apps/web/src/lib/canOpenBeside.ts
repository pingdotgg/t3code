import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { environmentThreadDetails } from "../state/threads";

/**
 * Whether a link in `hostRef`'s conversation names a subagent or side chat that can open beside it.
 * The host's own parent, like any other thread, opens only in its place. Handlers read this on the
 * event, so a message does not subscribe to its thread for each link.
 */
export function canOpenBeside(threadRef: ScopedThreadRef, hostRef: ScopedThreadRef | null) {
  const { environmentId, threadId } = threadRef;
  if (hostRef?.environmentId !== environmentId || hostRef.threadId === threadId) return false;
  const shell = readThreadShell(threadRef);
  if (shell !== null && sideThreadKindOf(shell) === null) return false;
  // The shell leaves out finished subagents, as host or as target. The host's loaded thread names
  // both its parent and the subagents it started.
  const host = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(hostRef))?.projection;
  if (host?.thread.lineage.parentThreadId === threadId) return false;
  return (
    shell !== null ||
    host?.subagents.some((subagent) => subagent.childThreadId === threadId) === true
  );
}
