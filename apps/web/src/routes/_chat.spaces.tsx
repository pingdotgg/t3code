import { createFileRoute, Outlet } from "@tanstack/react-router";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";

export const Route = createFileRoute("/_chat/spaces")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId; view?: "all" | "media" } => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.length > 0
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {}),
    ...(raw.view === "all" || raw.view === "media" ? { view: raw.view } : {}),
  }),
  component: Outlet,
});
