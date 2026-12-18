import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

/**
 * Matches every child thread belonging to a Studio: threads created directly
 * inside the Studio project plus cross-project tasks delegated from the Studio
 * main chat into a linked coding project.
 */
export function isStudioChildThread(
  thread: Pick<EnvironmentThreadShell, "id" | "environmentId" | "projectId" | "lineage">,
  studio: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly mainThreadId: ThreadId | null;
  },
): boolean {
  if (thread.environmentId !== studio.environmentId) return false;
  if (studio.mainThreadId !== null && thread.id === studio.mainThreadId) return false;
  if (thread.projectId === studio.projectId) return true;
  if (studio.mainThreadId === null) return false;
  return (
    thread.lineage.rootThreadId === studio.mainThreadId ||
    thread.lineage.parentThreadId === studio.mainThreadId
  );
}
