import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import {
  findRunForThread,
  runSpendView,
  runStatus,
  type RunConnection,
  type RunSpendView,
  type RunStatus,
  type RunViewContext,
} from "@t3tools/client-runtime/runs/presentation";
import type {
  PluginLiveState,
  PluginRun,
  PluginRunMessage,
  PluginRunRole,
  ThreadId,
} from "@t3tools/contracts";

export type EnvironmentRunsState =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly refresh: () => void }
  | { readonly kind: "ready"; readonly live: PluginLiveState };

export type RunForThread =
  | { readonly kind: "loading" }
  | { readonly kind: "none" }
  | {
      readonly kind: "run";
      readonly run: PluginRun;
      readonly role: PluginRunRole;
      readonly live: PluginLiveState;
    };

export function runForThread(state: EnvironmentRunsState, threadId: ThreadId | null): RunForThread {
  if (state.kind === "loading") return { kind: "loading" };
  if (state.kind === "failed" || threadId === null) return { kind: "none" };
  const match = findRunForThread(state.live.runs ?? [], threadId);
  return match === null ? { kind: "none" } : { kind: "run", ...match, live: state.live };
}

export function runConnection(
  phase: EnvironmentConnectionPresentation["phase"] | null,
  lastLiveAsOf: string | null,
): RunConnection {
  switch (phase) {
    case "connected":
      return { kind: "connected" };
    case "connecting":
    case "reconnecting":
      return { kind: "reconnecting" };
    case "offline":
    case "error":
    case "unsupported":
    case "available":
    case null:
      return { kind: "offline", lastSeenAt: lastLiveAsOf };
  }
}

export type RunRouteBody = "run" | "thread";

export function runRouteBody(input: {
  readonly match: RunForThread["kind"];
  readonly viewParam: unknown;
  readonly chosen: RunRouteBody | null;
}): RunRouteBody {
  if (input.match !== "run") return "thread";
  if (input.chosen !== null) return input.chosen;
  const view = Array.isArray(input.viewParam) ? input.viewParam[0] : input.viewParam;
  return view === "thread" ? "thread" : "run";
}

export interface RunStatusLineView {
  readonly status: RunStatus;
  readonly wave: { readonly current: number; readonly total: number } | null;
  readonly spend: RunSpendView | null;
  readonly tone: "info" | "warning" | "muted";
}

const STATUS_TONES: Record<RunStatus["kind"], RunStatusLineView["tone"]> = {
  running: "info",
  "needs-you": "warning",
  degraded: "warning",
  maintenance: "info",
  "rate-limited": "warning",
  offline: "muted",
  reconnecting: "muted",
  done: "muted",
  closed: "muted",
};

export function runStatusLineView(
  run: PluginRun,
  live: PluginLiveState,
  context: RunViewContext,
): RunStatusLineView {
  const status = runStatus(run, context);
  const wave = live.initiatives.find((initiative) => initiative.slug === run.slug)?.wave;
  const spend = runSpendView(run);
  return {
    status,
    wave: wave === undefined ? null : { current: wave.current, total: wave.total },
    spend: spend.usd === null && spend.ceilingUsd === null ? null : spend,
    tone: STATUS_TONES[status.kind],
  };
}

export function runRoleThreadId(run: PluginRun, role: PluginRunRole): ThreadId | null {
  return run.roles[role].threadId;
}

/** Messages still in flight or needing a way out, oldest first. */
export function runOutboxMessages(run: PluginRun): ReadonlyArray<PluginRunMessage> {
  return run.messages.filter(({ status }) => {
    switch (status) {
      case "queued":
      case "sending":
      case "unconfirmed":
      case "failed":
      case "stuck":
        return true;
      case "delivered":
      case "cancelled":
        return false;
    }
  });
}
