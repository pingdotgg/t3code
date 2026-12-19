import { createFileRoute } from "@tanstack/react-router";

import {
  CouncilLivePage,
  type CouncilLiveSearch,
  type CouncilLiveView,
} from "../components/council/CouncilLivePage";
import type { CouncilMode } from "@t3tools/contracts";

const VALID_VIEWS = new Set<CouncilLiveView>(["needs_approval", "active", "all"]);
const VALID_MODES = new Set<CouncilMode>(["ask", "backforth", "handoff", "loop"]);

function nonEmptyParam(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 200) : undefined;
}

export const Route = createFileRoute("/_chat/council")({
  validateSearch: (raw: Record<string, unknown>): CouncilLiveSearch => {
    const view =
      typeof raw.view === "string" && VALID_VIEWS.has(raw.view as CouncilLiveView)
        ? (raw.view as CouncilLiveView)
        : undefined;
    const mode =
      typeof raw.mode === "string" && VALID_MODES.has(raw.mode as CouncilMode)
        ? (raw.mode as CouncilMode)
        : undefined;
    return {
      env: nonEmptyParam(raw.env),
      project: nonEmptyParam(raw.project),
      session: nonEmptyParam(raw.session),
      ...(view === undefined || view === "all" ? {} : { view }),
      ...(mode === undefined ? {} : { mode }),
    };
  },
  component: CouncilLivePage,
});
