import { createFileRoute } from "@tanstack/react-router";

import { SandboxesPage } from "../components/sandbox/SandboxesPage";

export const Route = createFileRoute("/_chat/sandboxes")({
  validateSearch: (search): { sandbox?: string } =>
    typeof search.sandbox === "string" ? { sandbox: search.sandbox } : {},
  component: SandboxRoute,
});

function SandboxRoute() {
  const { sandbox } = Route.useSearch();
  return <SandboxesPage key={sandbox} initialSearch={sandbox ?? ""} />;
}
