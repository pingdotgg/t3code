import { createFileRoute } from "@tanstack/react-router";

import { ProjectPage } from "../moorage/products/ProductsPages";
import { readProjectSearch } from "../moorage/products/projectSearch";

function ProjectRoute() {
  const { projectSlug } = Route.useParams();
  return <ProjectPage projectSlug={projectSlug} address={Route.useSearch()} />;
}

export const Route = createFileRoute("/_chat/products/$projectSlug")({
  validateSearch: readProjectSearch,
  component: ProjectRoute,
});
