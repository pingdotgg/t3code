import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { createGoalAttentionGate } from "./goalNotifications.logic";

const attention = (key: string, threadId = "thread") => ({
  threadId: ThreadId.make(threadId),
  threadTitle: "Ship the parser",
  reason: "decision" as const,
  key,
});

it("tells the same waits of a thread once, though the subscription reads them again", () => {
  const isNew = createGoalAttentionGate();
  const here = EnvironmentId.make("here");
  const there = EnvironmentId.make("there");
  expect(isNew(here, attention("decision:r1"))).toBe(true);
  // The subscription's last value again, as after a reconnect.
  expect(isNew(here, attention("decision:r1"))).toBe(false);
  expect(isNew(here, attention("decision:r2"))).toBe(true);
  expect(isNew(here, attention("decision:r1", "other"))).toBe(true);
  expect(isNew(there, attention("decision:r1"))).toBe(true);
});
