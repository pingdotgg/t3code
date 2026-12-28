import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createContext, use } from "react";

export const ActiveNewTaskContext = createContext<{ readonly pendingKey: string | null } | null>(
  null,
);

export function useActiveNewTask() {
  return use(ActiveNewTaskContext);
}

// Its own context, so a reader of the id alone skips the new-task flow's other changes.
export const ActiveNewTaskEnvironmentContext = createContext<EnvironmentId | null>(null);

/** The machine the active new-task draft would start on, or null with no active draft. */
export function useActiveNewTaskEnvironmentId() {
  return use(ActiveNewTaskEnvironmentContext);
}
