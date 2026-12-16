import { assert, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

import { actionFromItem } from "./activityMapping.ts";

const tool = (over: Record<string, unknown>) =>
  ({
    id: "item-1",
    type: "dynamic_tool",
    status: "completed",
    title: "Read src/a.ts",
    input: { path: "src/a.ts" },
    ...over,
  }) as unknown as OrchestrationV2TurnItem;

it("shows the text of ACP content blocks as the action result", () => {
  const mapped = actionFromItem(
    tool({
      output: JSON.stringify([{ type: "content", content: { type: "text", text: "hello" } }]),
    }),
  );
  assert.strictEqual(mapped?.content["result"], "hello");
});

it("clips a long action label with a plain ellipsis", () => {
  const mapped = actionFromItem(tool({ title: `Read ${"x".repeat(200)}` }));
  const label = String(mapped?.content["action"]);
  assert.isTrue(label.endsWith("…"));
  assert.isFalse(label.includes("truncated"));
  assert.isAtMost(label.length, 100);
});
