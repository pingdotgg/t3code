import { assert, describe, it } from "@effect/vitest";

import { chooseMode } from "./modeChoice.ts";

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

  it("matches label slugs through the label normaliser, leaving text rules alone", () => {
    const normalizeLabelName = (name: string) => name.replace(/[-_]+/gu, " ");
    const slugged = [
      { id: "p-qa", name: "QA Pipe" },
      { id: "p-snake", name: "snake_case" },
    ];
    assert.deepStrictEqual(
      chooseMode({
        labels: ["J4:Pipeline/qa-pipe"],
        text: "",
        pipelines: slugged,
        defaultPipelineId: null,
        normalizeLabelName,
      }),
      { kind: "pipeline", pipelineId: "p-qa" },
    );
    assert.deepStrictEqual(
      chooseMode({
        labels: ["j4:pipeline/snake-case"],
        text: "",
        pipelines: slugged,
        defaultPipelineId: null,
        normalizeLabelName,
      }),
      { kind: "pipeline", pipelineId: "p-snake" },
    );
    assert.deepStrictEqual(
      chooseMode({
        labels: ["j4:pipeline/nope-x"],
        text: "",
        pipelines: slugged,
        defaultPipelineId: null,
        normalizeLabelName,
      }),
      { kind: "unknown", name: "nope-x" },
    );
    assert.deepStrictEqual(
      chooseMode({
        labels: [],
        text: "run qa-pipe",
        pipelines: slugged,
        defaultPipelineId: null,
        normalizeLabelName,
      }),
      { kind: "chat" },
    );
    // Linear passes no normaliser: its labels still match pipeline names exactly.
    assert.deepStrictEqual(
      chooseMode({
        labels: ["j4:pipeline/qa-pipe"],
        text: "",
        pipelines: slugged,
        defaultPipelineId: null,
      }),
      { kind: "unknown", name: "qa-pipe" },
    );
  });
});

describe("chooseMode with a project default", () => {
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
