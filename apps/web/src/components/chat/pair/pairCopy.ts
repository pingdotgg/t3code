import type { DispatchPairThreadRole } from "@t3tools/client-runtime/state/dispatch-pair";
import { msg, useMessages, type Msg } from "gt-react";

import type { PairAction, PairSeatStatusKind } from "./pairView.logic";

const ROLE_LABELS: Record<DispatchPairThreadRole, string | Msg> = {
  planner: msg({ context: "dispatch pair role, the chat that planned the work" })`Plan`,
  driver: msg({ context: "dispatch pair role, the agent that does the work" })`Driver`,
  supervisor: msg({ context: "dispatch pair role, the agent that watches the driver" })`Supervisor`,
};

const SEAT_STATUS_LABELS: Record<PairSeatStatusKind, string | Msg> = {
  starting: msg({ context: "dispatch pair seat status" })`Starting`,
  working: msg({ context: "dispatch pair seat status" })`Working`,
  idle: msg({ context: "dispatch pair seat status" })`Idle`,
  decision: msg({ context: "dispatch pair seat status" })`Decision`,
  paused: msg({ context: "dispatch pair seat status" })`Paused`,
  late: msg({ context: "dispatch pair seat status" })`Late`,
  stuck: msg({ context: "dispatch pair seat status" })`Stuck`,
  failed: msg({ context: "dispatch pair seat status" })`Failed`,
  stopped: msg({ context: "dispatch pair seat status" })`Stopped`,
  done: msg({ context: "dispatch pair seat status" })`Done`,
};

const ACTION_LABELS: Record<PairAction, string | Msg> = {
  "pause-supervision": msg({ context: "dispatch pair action" })`Pause supervision`,
  "resume-supervision": msg({ context: "dispatch pair action" })`Resume supervision`,
  "check-in": msg({ context: "dispatch pair action" })`Check in now`,
  stop: msg({ context: "dispatch pair action" })`Stop pair`,
  settle: msg({ context: "dispatch pair action" })`Settle pair`,
};

const AFTER_IT_STOPS = msg({
  context: "dispatch pair, why Settle pair is unavailable while the pair still runs",
})`After it stops`;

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
