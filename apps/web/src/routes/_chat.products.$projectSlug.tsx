import { createFileRoute } from "@tanstack/react-router";

import { ProjectPage } from "../moorage/products/ProductsPages";

interface ProjectSearch {
  view?: "goals" | "milestones";
  goal?: string;
  milestone?: string;
}

function ProjectRoute() {
  const { projectSlug } = Route.useParams();
  const { view, goal, milestone } = Route.useSearch();
  return (
    <ProjectPage
      projectSlug={projectSlug}
      view={view ?? "work"}
      chosen={(view === "goals" ? goal : milestone) ?? null}
    />
  );
}

export const Route = createFileRoute("/_chat/products/$projectSlug")({
  validateSearch: (raw: Record<string, unknown>): ProjectSearch => {
    if (raw.view === "goals")
      return { view: "goals", ...(typeof raw.goal === "string" ? { goal: raw.goal } : {}) };
    if (raw.view === "milestones")
      return {
        view: "milestones",
        ...(typeof raw.milestone === "string" ? { milestone: raw.milestone } : {}),
      };
    return {};
  },
  component: ProjectRoute,
});
