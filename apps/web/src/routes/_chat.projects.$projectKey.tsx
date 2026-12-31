import { createFileRoute } from "@tanstack/react-router";

import { ProjectOverviewPage } from "../components/sakuban/ProjectOverviewPage";

export interface ProjectOverviewSearch {
  readonly view?: "overview" | "board" | undefined;
  readonly mode?: "columns" | "document" | "compare" | undefined;
  readonly env?: string | undefined;
  readonly project?: string | undefined;
  readonly section?: string | undefined;
}

const trimParam = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export const Route = createFileRoute("/_chat/projects/$projectKey")({
  validateSearch: (raw: Record<string, unknown>): ProjectOverviewSearch => ({
    view: raw.view === "overview" || raw.view === "board" ? raw.view : undefined,
    mode:
      raw.mode === "columns" || raw.mode === "document" || raw.mode === "compare"
        ? raw.mode
        : undefined,
    env: trimParam(raw.env),
    project: trimParam(raw.project),
    section: trimParam(raw.section),
  }),
  component: ProjectOverviewPage,
});
