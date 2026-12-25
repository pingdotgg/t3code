import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { makeTurnUsageCheckpoints } from "./turnUsageCheckpoints.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const at = DateTime.makeUnsafe(0);

it("checkpoints only counters of an unviewed running turn and flushes the latest before settlement", () => {
  const usage = makeTurnUsageCheckpoints();
  const first = {
    type: "provider_turn.updated" as const,
    driver,
    providerTurn: {
      id: ProviderTurnId.make("turn"),
      providerThreadId: ProviderThreadId.make("provider-thread"),
      nodeId: NodeId.make("node"),
      runAttemptId: RunAttemptId.make("attempt"),
      nativeTurnRef: null,
      ordinal: 1,
      status: "running" as const,
      startedAt: at,
      completedAt: null,
    },
  };
  const update = (usedTokens: number, model = "original") => ({
    ...first,
    providerTurn: {
      ...first.providerTurn,
      model,
      tokenUsage: { usedTokens, updatedAt: DateTime.formatIso(at) },
    },
  });
  assert.isFalse(usage.offer(update(1), 0, false).hold);
  assert.isTrue(usage.offer(update(2), 1, false).hold);
  const deadline = usage.dueAt();
  assert.isTrue(usage.offer(update(3), 2, false).hold);
  assert.isUndefined(usage.takeDue(deadline - 1));
  assert.deepEqual(usage.takeDue(deadline), update(3));
  assert.isFalse(usage.offer(update(4), deadline + 1, true).hold);
  assert.isFalse(usage.offer(update(5, "changed"), deadline + 2, false).hold);
  assert.isTrue(usage.offer(update(6, "changed"), deadline + 3, false).hold);
  // Claude's weak ref follows each reply; writing every move would undo the hold.
  const claude = makeTurnUsageCheckpoints();
  const replied = (usedTokens: number, nativeId: string) => {
    const event = update(usedTokens);
    const nativeTurnRef = { driver, nativeId, strength: "weak" as const };
    return { ...event, providerTurn: { ...event.providerTurn, nativeTurnRef } };
  };
  assert.isFalse(claude.offer(replied(1, "reply-1"), 0, false).hold);
  assert.isTrue(claude.offer(replied(2, "reply-2"), 1, false).hold);
  assert.deepEqual(claude.finish(), replied(2, "reply-2"));
  assert.deepEqual(
    usage.offer(
      { ...first, providerTurn: { ...first.providerTurn, status: "interrupted" } },
      deadline + 4,
      false,
    ).flush,
    update(6, "changed"),
  );
  assert.isUndefined(usage.finish());
});
