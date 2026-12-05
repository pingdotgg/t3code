import { createFileRoute } from "@tanstack/react-router";

import { SandboxesPage } from "../components/sandbox/SandboxesPage";

export const Route = createFileRoute("/_chat/sandboxes")({
  component: SandboxesPage,
});
