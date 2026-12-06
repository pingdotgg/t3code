import { createContext, use } from "react";

export interface WorkflowSidebarHost {
  /** Portal target inside the shared `<Sidebar>`, or null while a mobile sheet is closed. */
  readonly slot: HTMLElement | null;
  /** True when mounted inside `AppSidebarLayout`, which owns the shared `<Sidebar>`. */
  readonly managed: boolean;
}

const UNMANAGED: WorkflowSidebarHost = { slot: null, managed: false };

export const WorkflowSidebarSlotContext = createContext<WorkflowSidebarHost>(UNMANAGED);

export function useWorkflowSidebarHost(): WorkflowSidebarHost {
  return use(WorkflowSidebarSlotContext);
}
