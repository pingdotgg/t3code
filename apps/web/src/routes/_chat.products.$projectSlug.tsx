import { createFileRoute } from "@tanstack/react-router";

import { ProjectPage } from "../moorage/products/ProductsPages";

function ProjectRoute() {
  const { projectSlug } = Route.useParams();
  const { view, milestone } = Route.useSearch();
  return (
    <ProjectPage projectSlug={projectSlug} view={view ?? "work"} milestoneKey={milestone ?? null} />
  );
}

export const Route = createFileRoute("/_chat/products/$projectSlug")({
  validateSearch: (raw: Record<string, unknown>): { view?: "milestones"; milestone?: string } =>
    raw.view === "milestones"
      ? {
          view: "milestones",
          ...(typeof raw.milestone === "string" ? { milestone: raw.milestone } : {}),
        }
      : {},
  component: ProjectRoute,
});
