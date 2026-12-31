import { assert, it } from "@effect/vitest";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";

import { copilotToolItem, type CopilotItemBase } from "./toolItems.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const base: CopilotItemBase = {
  id: TurnItemId.make("item:view"),
  threadId: ThreadId.make("thread"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
};

const view = (path: string) =>
  copilotToolItem(base, {
    start: { toolCallId: "view-1", toolName: "view", arguments: { path } },
    streamedOutput: "",
  });

it("records the image a view opened on the read itself", () => {
  const image = view("/repo/shot.png");
  assert.equal(image.type === "dynamic_tool" ? image.viewedImagePath : null, "/repo/shot.png");
  const text = view("/repo/notes.md");
  assert.equal(text.type === "dynamic_tool" ? text.viewedImagePath : null, undefined);
});
