import { createContext, use } from "react";

import { createPublishedValue, usePublishedValue } from "../lib/publishedValue";

export type ActiveNewTask = { readonly pendingKey: string | null } | null;

/** Wraps the whole app, so the new-task flow publishes through a store that never changes. */
export const ActiveNewTaskContext = createContext(createPublishedValue<ActiveNewTask>(null));

export function useActiveNewTask() {
  return usePublishedValue(use(ActiveNewTaskContext));
}
