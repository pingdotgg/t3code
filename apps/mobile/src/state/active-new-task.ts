import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createContext, use } from "react";

export const ActiveNewTaskContext = createContext<{ readonly pendingKey: string | null } | null>(
  null,
);

export function useActiveNewTask() {
  return use(ActiveNewTaskContext);
}

// Keep palette readers independent of changes to the draft composer.
export const ActiveNewTaskTargetContext = createContext<{
  readonly selectedProject: {
    readonly id: ProjectId;
    readonly environmentId: EnvironmentId;
  } | null;
  readonly stampedEnvironmentId: EnvironmentId | null;
} | null>(null);

export function useActiveNewTaskTarget() {
  return use(ActiveNewTaskTargetContext);
}
