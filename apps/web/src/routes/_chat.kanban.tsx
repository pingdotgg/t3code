import { createFileRoute } from "@tanstack/react-router";

import { KanbanBoardPage } from "../components/kanban/KanbanBoardPage";

export interface KanbanSearch {
  readonly project?: string | undefined;
}

export const Route = createFileRoute("/_chat/kanban")({
  validateSearch: (raw: Record<string, unknown>): KanbanSearch => ({
    project: typeof raw.project === "string" && raw.project.trim() ? raw.project.trim() : undefined,
  }),
  component: KanbanBoardPage,
});
