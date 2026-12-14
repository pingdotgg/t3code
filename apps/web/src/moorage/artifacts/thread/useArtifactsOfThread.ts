import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { useThreadShells } from "~/state/entities";
import { useThreadArtifacts } from "./threadArtifacts";

/** What the thread an address names holds, or null when the address names none. */
export function useArtifactsOfThread(threadId: string | undefined) {
  const shell = useThreadShells(threadId !== undefined).find(({ id }) => id === threadId);
  const threadRef = shell ? scopeThreadRef(shell.environmentId, shell.id) : null;
  const artifacts = useThreadArtifacts(threadRef);
  if (threadId === undefined) return null;
  const title = shell?.title ?? "A thread that is gone";
  return {
    threadRef,
    title,
    artifacts: artifacts.map((entry) => ({ ...entry, thread: title })),
  };
}
