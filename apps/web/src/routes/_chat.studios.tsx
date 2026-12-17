import { createFileRoute } from "@tanstack/react-router";

import { StudiosHomePage, type StudiosSearch } from "~/studios/StudiosHomePage";

export const Route = createFileRoute("/_chat/studios")({
  validateSearch: (raw: Record<string, unknown>): StudiosSearch =>
    raw.create === true || raw.create === "true" || raw.create === "1" ? { create: true } : {},
  component: StudiosHomePage,
});
