import { assert, it } from "@effect/vitest";

import { projectThreadSnapshot } from "../../domain/thread/timeline.ts";
import { item, projection, run } from "../../domain/thread/timeline.test-fixtures.ts";
import { minimapTurns } from "./TimelineRows.ts";

it("the minimap preview keeps a turn's reply when a later wake answers blank, as apps/web (#51614)", () => {
  const [user] = projection.visibleTurnItems;
  const { rows } = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user"), run("run-2", 2, "completed", "msg-wake")],
    visibleTurnItems: [
      ...(user === undefined ? [] : [user]),
      item(1, {
        id: "answer-1",
        type: "assistant_message",
        messageId: "msg-answer",
        text: "Added clamp to src/math.ts.",
        streaming: false,
      }),
      item(2, {
        id: "wake-1",
        type: "assistant_message",
        runId: "run-2",
        messageId: "msg-wake",
        text: " ",
        streaming: false,
      }),
    ],
  });
  assert.strictEqual(minimapTurns(rows)[0]?.assistantText, "Added clamp to src/math.ts.");
});
