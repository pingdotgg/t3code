import {
  BOT_MAX_HANDOFF_DEPTH,
  type BotActivityStatus,
  type BotHandoff,
  type BotHandoffStatus,
  type BotId,
  type BotInboxItem,
  type BotInboxItemStatus,
  type BotLifecycleStatus,
} from "@t3tools/contracts";
import * as Result from "effect/Result";

export type BotLifecycleEvent = { readonly type: "archive" } | { readonly type: "restore" };

export type BotLifecycleTransitionError =
  | { readonly reason: "already_archived" }
  | { readonly reason: "already_active" };

export function transitionBotLifecycle(
  current: BotLifecycleStatus,
  event: BotLifecycleEvent,
): Result.Result<BotLifecycleStatus, BotLifecycleTransitionError> {
  switch (current) {
    case "active":
      switch (event.type) {
        case "archive":
          return Result.succeed("archived");
        case "restore":
          return Result.fail({ reason: "already_active" });
      }
    case "archived":
      switch (event.type) {
        case "restore":
          return Result.succeed("active");
        case "archive":
          return Result.fail({ reason: "already_archived" });
      }
  }
}

export type BotHandoffEvent =
  | { readonly type: "start" }
  | { readonly type: "complete" }
  | { readonly type: "fail" }
  | { readonly type: "cancel" };

export type BotHandoffTransitionError = {
  readonly reason: "terminal_state" | "invalid_transition";
  readonly from: BotHandoffStatus;
  readonly event: BotHandoffEvent["type"];
};

export const isTerminalHandoffStatus = (status: BotHandoffStatus): boolean =>
  status === "completed" || status === "failed" || status === "cancelled";

export const isActiveHandoffStatus = (status: BotHandoffStatus): boolean =>
  status === "pending" || status === "working";

export function transitionBotHandoff(
  current: BotHandoffStatus,
  event: BotHandoffEvent,
): Result.Result<BotHandoffStatus, BotHandoffTransitionError> {
  switch (current) {
    case "completed":
    case "failed":
    case "cancelled":
      return Result.fail({ reason: "terminal_state", from: current, event: event.type });
    case "pending":
      switch (event.type) {
        case "start":
          return Result.succeed("working");
        case "cancel":
          return Result.succeed("cancelled");
        case "fail":
          return Result.succeed("failed");
        case "complete":
          return Result.fail({ reason: "invalid_transition", from: current, event: event.type });
      }
    case "working":
      switch (event.type) {
        case "complete":
          return Result.succeed("completed");
        case "fail":
          return Result.succeed("failed");
        case "cancel":
          return Result.succeed("cancelled");
        case "start":
          return Result.fail({ reason: "invalid_transition", from: current, event: event.type });
      }
  }
}

export interface ActiveHandoffEdge {
  readonly fromBotId: BotId;
  readonly toBotId: BotId;
  readonly status: BotHandoffStatus;
}

export type HandoffGraphValidationError =
  | { readonly reason: "self_handoff"; readonly botId: BotId }
  | { readonly reason: "depth_exceeded"; readonly depth: number; readonly maxDepth: number }
  | { readonly reason: "cycle_detected"; readonly fromBotId: BotId; readonly toBotId: BotId };

/**
 * Validates that adding an active edge `fromBotId -> toBotId` at `depth`
 * preserves acyclicity over all active (`pending` | `working`) handoffs,
 * forbids self-handoffs, and stays within `1..BOT_MAX_HANDOFF_DEPTH`.
 */
export function validateHandoffCreation(input: {
  readonly fromBotId: BotId;
  readonly toBotId: BotId;
  readonly depth: number;
  readonly existingHandoffs: ReadonlyArray<ActiveHandoffEdge>;
}): Result.Result<void, HandoffGraphValidationError> {
  if (input.fromBotId === input.toBotId) {
    return Result.fail({ reason: "self_handoff", botId: input.fromBotId });
  }
  if (!Number.isInteger(input.depth) || input.depth < 1 || input.depth > BOT_MAX_HANDOFF_DEPTH) {
    return Result.fail({
      reason: "depth_exceeded",
      depth: input.depth,
      maxDepth: BOT_MAX_HANDOFF_DEPTH,
    });
  }

  // Build adjacency list over currently active handoffs and check if `fromBotId`
  // is already reachable from `toBotId` (which would close a directed cycle).
  const adjacency = new Map<BotId, Array<BotId>>();
  for (const edge of input.existingHandoffs) {
    if (!isActiveHandoffStatus(edge.status)) continue;
    const targets = adjacency.get(edge.fromBotId);
    if (targets === undefined) {
      adjacency.set(edge.fromBotId, [edge.toBotId]);
    } else {
      targets.push(edge.toBotId);
    }
  }

  const visited = new Set<BotId>([input.toBotId]);
  const queue: Array<BotId> = [input.toBotId];
  while (queue.length > 0) {
    const node = queue.shift()!;
    const neighbors = adjacency.get(node);
    if (neighbors === undefined) continue;
    for (const next of neighbors) {
      if (next === input.fromBotId) {
        return Result.fail({
          reason: "cycle_detected",
          fromBotId: input.fromBotId,
          toBotId: input.toBotId,
        });
      }
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  return Result.succeed(undefined);
}

export type BotInboxEvent =
  | { readonly type: "resolve" }
  | { readonly type: "dismiss" }
  | { readonly type: "expire" };

export type BotInboxTransitionError = {
  readonly reason: "not_pending";
  readonly from: BotInboxItemStatus;
  readonly event: BotInboxEvent["type"];
};

export function transitionBotInboxItem(
  current: BotInboxItemStatus,
  event: BotInboxEvent,
): Result.Result<BotInboxItemStatus, BotInboxTransitionError> {
  if (current !== "pending") {
    return Result.fail({ reason: "not_pending", from: current, event: event.type });
  }
  switch (event.type) {
    case "resolve":
      return Result.succeed("resolved");
    case "dismiss":
      return Result.succeed("dismissed");
    case "expire":
      return Result.succeed("expired");
  }
}

const isTerminalRunInboxItem = (item: Pick<BotInboxItem, "kind">): boolean =>
  item.kind === "run_completed" || item.kind === "run_failed";

/**
 * Pure deterministic live activity projection with strict priority:
 * `needs_approval > needs_input > working > error > idle`.
 */
export function deriveBotLiveActivity(input: {
  readonly botId: BotId;
  readonly inbox: ReadonlyArray<Pick<BotInboxItem, "kind" | "status" | "createdAt" | "updatedAt">>;
  readonly handoffs: ReadonlyArray<Pick<BotHandoff, "toBotId" | "status">>;
  readonly hasActiveThreadRun?: boolean | undefined;
}): BotActivityStatus {
  const pending = input.inbox.filter((item) => item.status === "pending");
  if (pending.some((item) => item.kind === "permission_approval")) {
    return "needs_approval";
  }
  if (pending.some((item) => item.kind === "user_question")) {
    return "needs_input";
  }
  if (
    input.hasActiveThreadRun === true ||
    input.handoffs.some(
      (handoff) => handoff.toBotId === input.botId && handoff.status === "working",
    )
  ) {
    return "working";
  }

  let latestRun: Pick<BotInboxItem, "kind" | "status" | "createdAt" | "updatedAt"> | null = null;
  for (const item of input.inbox) {
    if (!isTerminalRunInboxItem(item)) continue;
    if (
      latestRun === null ||
      item.createdAt > latestRun.createdAt ||
      (item.createdAt === latestRun.createdAt && item.updatedAt > latestRun.updatedAt)
    ) {
      latestRun = item;
    }
  }
  if (latestRun?.kind === "run_failed" && latestRun.status === "pending") {
    return "error";
  }
  return "idle";
}

const SILENT_SENTINEL_MARKERS = new Set(["no_reply", "heartbeat_ok", "[[no-update]]", "[silent]"]);

/**
 * True when a routine/healthcheck reply carries no actionable update and should
 * suppress unread badges, inbox entries, and notifications.
 */
export function isSilentBotReply(text: string | null | undefined): boolean {
  if (text === null || text === undefined) return true;
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  return SILENT_SENTINEL_MARKERS.has(trimmed.toLowerCase());
}
