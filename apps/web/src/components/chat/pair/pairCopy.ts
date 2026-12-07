import type { DispatchPairThreadRole } from "@t3tools/client-runtime/state/dispatch-pair";
import { msg, useMessages } from "gt-react";

import type { PairAction, PairSeatStatusKind } from "./pairView.logic";

const ROLE_LABELS: Record<DispatchPairThreadRole, string> = {
  planner: msg("Plan", { $context: "dispatch pair role, the chat that planned the work" }),
  driver: msg("Driver", { $context: "dispatch pair role, the agent that does the work" }),
  supervisor: msg("Supervisor", {
    $context: "dispatch pair role, the agent that watches the driver",
  }),
};

const SEAT_STATUS_LABELS: Record<PairSeatStatusKind, string> = {
  starting: msg("Starting", { $context: "dispatch pair seat status" }),
  working: msg("Working", { $context: "dispatch pair seat status" }),
  idle: msg("Idle", { $context: "dispatch pair seat status" }),
  decision: msg("Decision", { $context: "dispatch pair seat status" }),
  paused: msg("Paused", { $context: "dispatch pair seat status" }),
  late: msg("Late", { $context: "dispatch pair seat status" }),
  stuck: msg("Stuck", { $context: "dispatch pair seat status" }),
  failed: msg("Failed", { $context: "dispatch pair seat status" }),
  stopped: msg("Stopped", { $context: "dispatch pair seat status" }),
  done: msg("Done", { $context: "dispatch pair seat status" }),
};

const ACTION_LABELS: Record<PairAction, string> = {
  "pause-supervision": msg("Pause supervision", { $context: "dispatch pair action" }),
  "resume-supervision": msg("Resume supervision", { $context: "dispatch pair action" }),
  "check-in": msg("Check in now", { $context: "dispatch pair action" }),
  stop: msg("Stop pair", { $context: "dispatch pair action" }),
  settle: msg("Settle pair", { $context: "dispatch pair action" }),
};

const AFTER_IT_STOPS = msg("After it stops", {
  $context: "dispatch pair, why Settle pair is unavailable while the pair still runs",
});

export function usePairRoleLabel(): (role: DispatchPairThreadRole) => string {
  const m = useMessages();
  return (role) => m(ROLE_LABELS[role]);
}

export function usePairSeatStatusLabel(): (status: PairSeatStatusKind) => string {
  const m = useMessages();
  return (status) => m(SEAT_STATUS_LABELS[status]);
}

export function usePairActionText(): (action: PairAction) => string {
  const m = useMessages();
  return (action) => m(ACTION_LABELS[action]);
}

export function useAfterItStopsText(): () => string {
  const m = useMessages();
  return () => m(AFTER_IT_STOPS);
}
