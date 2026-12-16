import { assert, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

import { actionFromItem, chooseMode } from "./activityMapping.ts";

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

it('asks about an unknown name after "run pipeline" but treats other "run" text as chat', () => {
  const pipelines = [{ id: "p1", name: "QA Pipe" }];
  const choose = (text: string) =>
    chooseMode({ labels: [], text, pipelines, defaultPipelineId: null });
  assert.deepStrictEqual(choose("@app run pipeline nope"), { kind: "unknown", name: "nope" });
  assert.deepStrictEqual(choose("@app run pipeline qa pipe"), {
    kind: "pipeline",
    pipelineId: "p1",
  });
  assert.deepStrictEqual(choose("@app run qa pipe"), { kind: "pipeline", pipelineId: "p1" });
  assert.deepStrictEqual(choose("@app run the tests"), { kind: "chat" });
});
