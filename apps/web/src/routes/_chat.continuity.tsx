import type { ContinuityDestination } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { ContinuityPage, type ContinuitySearch } from "../components/continuity/ContinuityPage";

const VALID_TABS = new Set<string>([
  "all",
  "can_resume",
  "needs_you",
  "waiting",
  "running",
  "closed",
]);

function readStringParam(value: unknown, maxLength = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, maxLength);
}

export const Route = createFileRoute("/_chat/continuity")({
  validateSearch: (raw: Record<string, unknown>): ContinuitySearch => {
    const rawTab = typeof raw.tab === "string" ? raw.tab : undefined;
    const tab: ContinuitySearch["tab"] =
      rawTab !== undefined && VALID_TABS.has(rawTab)
        ? (rawTab as "all" | ContinuityDestination)
        : undefined;
    return {
      env: readStringParam(raw.env),
      tab,
      project: readStringParam(raw.project),
      q: readStringParam(raw.q, 120),
      thread: readStringParam(raw.thread),
      view: raw.view === "audit" ? "audit" : undefined,
    };
  },
  component: ContinuityPage,
});
