import { createFileRoute } from "@tanstack/react-router";

import { LearningsPage, type LearningsSearch } from "../components/learnings/LearningsPage";

export const Route = createFileRoute("/_chat/learnings")({
  validateSearch: (raw: Record<string, unknown>): LearningsSearch => ({
    env: typeof raw.env === "string" && raw.env.trim() ? raw.env : undefined,
  }),
  component: LearningsPage,
});
