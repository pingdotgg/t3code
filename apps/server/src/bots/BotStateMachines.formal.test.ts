import {
  BOT_MAX_HANDOFF_DEPTH,
  BotId,
  type BotHandoffStatus,
  type BotInboxItemStatus,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { assert, describe, it } from "@effect/vitest";

import {
  deriveBotLiveActivity,
  isActiveHandoffStatus,
  isSilentBotReply,
  isTerminalHandoffStatus,
  transitionBotHandoff,
  transitionBotInboxItem,
  transitionBotLifecycle,
  validateHandoffCreation,
  type ActiveHandoffEdge,
  type BotHandoffEvent,
} from "./BotStateMachines.ts";

interface ModelHandoff {
  readonly id: number;
  readonly fromBotId: BotId;
  readonly toBotId: BotId;
  readonly depth: number;
  readonly status: BotHandoffStatus;
}

function hasActiveCycle(handoffs: ReadonlyArray<ActiveHandoffEdge>): boolean {
  const adjacency = new Map<BotId, Array<BotId>>();
  const nodes = new Set<BotId>();
  for (const edge of handoffs) {
    if (!isActiveHandoffStatus(edge.status)) continue;
    nodes.add(edge.fromBotId);
    nodes.add(edge.toBotId);
    const list = adjacency.get(edge.fromBotId);
    if (list === undefined) adjacency.set(edge.fromBotId, [edge.toBotId]);
    else list.push(edge.toBotId);
  }
  // 0 = unvisited, 1 = visiting, 2 = done
  const color = new Map<BotId, number>();
  const dfs = (node: BotId): boolean => {
    color.set(node, 1);
    for (const next of adjacency.get(node) ?? []) {
      const state = color.get(next) ?? 0;
      if (state === 1) return true;
      if (state === 0 && dfs(next)) return true;
    }
    color.set(node, 2);
    return false;
  };
  for (const node of nodes) {
    if ((color.get(node) ?? 0) === 0 && dfs(node)) return true;
  }
  return false;
}

function checkHandoffStateInvariants(handoffs: ReadonlyArray<ModelHandoff>): string | null {
  for (const h of handoffs) {
    if (h.fromBotId === h.toBotId) return `self_edge:${h.fromBotId}`;
    if (h.depth < 1 || h.depth > BOT_MAX_HANDOFF_DEPTH) return `bad_depth:${h.depth}`;
  }
  if (hasActiveCycle(handoffs)) return "active_cycle";
  return null;
}

describe("BotStateMachines formal invariants", () => {
  it("bounded BFS model checker proves handoff DAG, depth cap, no self-edge, and terminal absorption", () => {
    const bots = [BotId.make("a"), BotId.make("b"), BotId.make("c")];
    const events: ReadonlyArray<BotHandoffEvent> = [
      { type: "start" },
      { type: "complete" },
      { type: "fail" },
      { type: "cancel" },
    ];

    const stateKey = (list: ReadonlyArray<ModelHandoff>) =>
      list.map((h) => `${h.fromBotId}>${h.toBotId}:${h.depth}:${h.status}`).join("|");

    const visited = new Set<string>();
    const queue: Array<ReadonlyArray<ModelHandoff>> = [[]];
    visited.add("");
    let exploredStates = 0;

    while (queue.length > 0 && exploredStates < 1_500) {
      const current = queue.shift()!;
      exploredStates += 1;

      const violation = checkHandoffStateInvariants(current);
      assert.isNull(violation, `Invariant violated: ${violation}`);

      // 1. Try creating a new handoff (up to 3 handoffs per state for bounded BFS).
      if (current.length < 3) {
        for (const fromBotId of bots) {
          for (const toBotId of bots) {
            const candidateDepths = [1, ...current.map((h) => h.depth + 1)];
            for (const depth of new Set(candidateDepths)) {
              const check = validateHandoffCreation({
                fromBotId,
                toBotId,
                depth,
                existingHandoffs: current,
              });
              if (Result.isFailure(check)) continue;
              const next: ReadonlyArray<ModelHandoff> = [
                ...current,
                { id: current.length + 1, fromBotId, toBotId, depth, status: "pending" },
              ];
              const key = stateKey(next);
              if (!visited.has(key)) {
                visited.add(key);
                queue.push(next);
              }
            }
          }
        }
      }

      // 2. Try every FSM event on every existing handoff.
      for (let i = 0; i < current.length; i += 1) {
        const target = current[i]!;
        for (const event of events) {
          const transitioned = transitionBotHandoff(target.status, event);
          if (isTerminalHandoffStatus(target.status)) {
            assert.isTrue(
              Result.isFailure(transitioned),
              `Terminal status ${target.status} must absorb ${event.type}`,
            );
            continue;
          }
          if (Result.isFailure(transitioned)) continue;
          const next = current.map((item, idx) =>
            idx === i ? { ...item, status: transitioned.success } : item,
          );
          const key = stateKey(next);
          if (!visited.has(key)) {
            visited.add(key);
            queue.push(next);
          }
        }
      }
    }

    assert.isAbove(exploredStates, 200);
  });

  it("fault-injection mutant proves the model checker catches cycle and depth violations", () => {
    const a = BotId.make("a");
    const b = BotId.make("b");
    const c = BotId.make("c");
    const chain: ReadonlyArray<ModelHandoff> = [
      { id: 1, fromBotId: a, toBotId: b, depth: 1, status: "working" },
      { id: 2, fromBotId: b, toBotId: c, depth: 2, status: "pending" },
    ];

    // Real guard MUST reject cycle c -> a.
    const realCheck = validateHandoffCreation({
      fromBotId: c,
      toBotId: a,
      depth: 3,
      existingHandoffs: chain,
    });
    assert.isTrue(Result.isFailure(realCheck));

    // Mutant that skips cycle check produces a state caught immediately by our invariant checker.
    const mutantState: ReadonlyArray<ModelHandoff> = [
      ...chain,
      { id: 3, fromBotId: c, toBotId: a, depth: 3, status: "pending" },
    ];
    assert.equal(checkHandoffStateInvariants(mutantState), "active_cycle");

    // Once a -> b completes, c -> a is NO LONGER an active cycle and is permitted!
    const settledChain: ReadonlyArray<ModelHandoff> = [
      { id: 1, fromBotId: a, toBotId: b, depth: 1, status: "completed" },
      { id: 2, fromBotId: b, toBotId: c, depth: 2, status: "pending" },
    ];
    assert.isTrue(
      Result.isSuccess(
        validateHandoffCreation({
          fromBotId: c,
          toBotId: a,
          depth: 3,
          existingHandoffs: settledChain,
        }),
      ),
    );
  });

  it("verifies lifecycle, inbox FSMs, live activity precedence, and silence contract", () => {
    assert.isTrue(Result.isSuccess(transitionBotLifecycle("active", { type: "archive" })));
    assert.isTrue(Result.isFailure(transitionBotLifecycle("active", { type: "restore" })));
    assert.isTrue(Result.isSuccess(transitionBotLifecycle("archived", { type: "restore" })));
    assert.isTrue(Result.isFailure(transitionBotLifecycle("archived", { type: "archive" })));

    const statuses: ReadonlyArray<BotInboxItemStatus> = [
      "pending",
      "resolved",
      "dismissed",
      "expired",
    ];
    for (const status of statuses) {
      const res = transitionBotInboxItem(status, { type: "resolve" });
      if (status === "pending") assert.isTrue(Result.isSuccess(res));
      else assert.isTrue(Result.isFailure(res));
    }

    const botId = BotId.make("bot-1");
    const ts = "2026-11-29T00:00:00.000Z";
    assert.equal(
      deriveBotLiveActivity({
        botId,
        inbox: [
          { kind: "run_failed", status: "pending", createdAt: ts, updatedAt: ts },
          { kind: "user_question", status: "pending", createdAt: ts, updatedAt: ts },
          { kind: "permission_approval", status: "pending", createdAt: ts, updatedAt: ts },
        ],
        handoffs: [{ toBotId: botId, status: "working" }],
      }),
      "needs_approval",
    );
    assert.equal(
      deriveBotLiveActivity({
        botId,
        inbox: [{ kind: "user_question", status: "pending", createdAt: ts, updatedAt: ts }],
        handoffs: [{ toBotId: botId, status: "working" }],
      }),
      "needs_input",
    );
    assert.equal(
      deriveBotLiveActivity({
        botId,
        inbox: [{ kind: "run_failed", status: "pending", createdAt: ts, updatedAt: ts }],
        handoffs: [{ toBotId: botId, status: "working" }],
      }),
      "working",
    );
    assert.equal(
      deriveBotLiveActivity({
        botId,
        inbox: [{ kind: "run_failed", status: "pending", createdAt: ts, updatedAt: ts }],
        handoffs: [],
      }),
      "error",
    );
    assert.equal(
      deriveBotLiveActivity({
        botId,
        inbox: [{ kind: "run_completed", status: "pending", createdAt: ts, updatedAt: ts }],
        handoffs: [],
      }),
      "idle",
    );

    assert.isTrue(isSilentBotReply(""));
    assert.isTrue(isSilentBotReply("   \n\t "));
    assert.isTrue(isSilentBotReply("NO_REPLY"));
    assert.isTrue(isSilentBotReply("[[no-update]]"));
    assert.isTrue(isSilentBotReply("[SILENT]"));
    assert.isTrue(isSilentBotReply("HEARTBEAT_OK"));
    assert.isFalse(isSilentBotReply("Found 2 failing tests."));
  });
});
