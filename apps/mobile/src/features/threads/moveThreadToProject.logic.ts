import { threadMoveTargets, type EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ServerConfig } from "@t3tools/contracts";

/**
 * Projects the legacy "Move to project" submenu offers. Servers that move a thread's workspace
 * replace it with "Move to project…", even where this connection may not use that move.
 */
export function legacyThreadMoveTargets(input: {
  readonly thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "projectId" | "lineage" | "handoff" | "archivedAt"
  >;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly config: Pick<ServerConfig, "environment" | "scratchWorkspaceRoot"> | undefined;
  readonly permitted: boolean;
}): ReadonlyArray<EnvironmentProject> {
  const { thread, config } = input;
  const capabilities = config?.environment.capabilities;
  if (
    !input.permitted ||
    capabilities?.threadWorkspaceMoves === true ||
    capabilities?.threadMoveToProject !== true ||
    thread.lineage.relationshipToParent === "subagent" ||
    !threadCanStartHandoff(thread.handoff) ||
    thread.archivedAt !== null
  )
    return [];
  return threadMoveTargets(input.projects, thread, config?.scratchWorkspaceRoot);
}
