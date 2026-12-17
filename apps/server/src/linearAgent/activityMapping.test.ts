import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

import { actionFromItem, chooseMode, distinctLabels } from "./activityMapping.ts";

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

describe("chooseMode", () => {
  const pipelines = [
    { id: "p-qa", name: "QA Pipe" },
    { id: "p-review", name: "Review" },
    { id: "p-review-deep", name: "Review deep" },
  ];
  it.each([
    ["run pipeline nope", { kind: "unknown", name: "nope" }],
    ["run pipeline nope, please", { kind: "unknown", name: "nope" }],
    ["run pipeline qa pipe", { kind: "pipeline", pipelineId: "p-qa" }],
    ["run pipeline Review on this issue", { kind: "pipeline", pipelineId: "p-review" }],
    ["run pipeline review deep, then report", { kind: "pipeline", pipelineId: "p-review-deep" }],
    ["run pipeline Reviewer", { kind: "unknown", name: "Reviewer" }],
    ["run pipeline\nReview", { kind: "chat" }],
    ["run qa pipe", { kind: "pipeline", pipelineId: "p-qa" }],
    ["run review on this issue", { kind: "chat" }],
    ["run the tests", { kind: "chat" }],
  ] as const)("%j", (text, expected) => {
    assert.deepStrictEqual(
      chooseMode({ labels: [], text: `@app ${text}`, pipelines, defaultPipelineId: null }),
      expected,
    );
  });

  it("lets a label beat the text", () => {
    assert.deepStrictEqual(
      chooseMode({
        labels: ["j4:pipeline/qa pipe"],
        text: "run pipeline Review",
        pipelines,
        defaultPipelineId: null,
      }),
      { kind: "pipeline", pipelineId: "p-qa" },
    );
  });
});

describe("chooseMode with a Linear project default", () => {
  const pipelines = [
    { id: "p-ship", name: "Ship feature" },
    { id: "p-review", name: "Review" },
    { id: "p-team", name: "Team flow" },
  ];
  const choose = (over: Partial<Parameters<typeof chooseMode>[0]>) =>
    chooseMode({
      labels: [],
      text: "@app please look",
      pipelines,
      projectPipelineId: "p-ship",
      defaultPipelineId: "p-team",
      ...over,
    });

  it("starts the project's pipeline without a label or command, ahead of the team default", () => {
    assert.deepStrictEqual(choose({}), { kind: "pipeline", pipelineId: "p-ship" });
  });

  it("lets the chat label, the pipeline label and a command override it", () => {
    assert.deepStrictEqual(choose({ labels: ["j4:chat"] }), { kind: "chat" });
    assert.deepStrictEqual(choose({ labels: ["j4:pipeline/Review"] }), {
      kind: "pipeline",
      pipelineId: "p-review",
    });
    assert.deepStrictEqual(choose({ text: "@app run pipeline Review" }), {
      kind: "pipeline",
      pipelineId: "p-review",
    });
  });

  it("falls back to the team default, then chat, when the project has none", () => {
    assert.deepStrictEqual(choose({ projectPipelineId: null }), {
      kind: "pipeline",
      pipelineId: "p-team",
    });
    assert.deepStrictEqual(choose({ projectPipelineId: undefined, defaultPipelineId: null }), {
      kind: "chat",
    });
  });
});

describe("distinctLabels", () => {
  it("tells repeated and reserved labels apart", () => {
    assert.deepStrictEqual(
      distinctLabels(
        [
          { label: "App", value: "a", detail: "/code/app" },
          { label: "app", value: "b", detail: "/work/app" },
          { label: "Chat instead", value: "c" },
          { label: "Ship", value: "d" },
          { label: "Ship", value: "e" },
        ],
        ["Chat instead"],
      ).map((option) => option.label),
      ["App (/code/app)", "app (/work/app)", "Chat instead (2)", "Ship", "Ship (2)"],
    );
  });
});
