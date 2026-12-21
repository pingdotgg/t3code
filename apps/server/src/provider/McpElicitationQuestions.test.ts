import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import { classifyMcpElicitation } from "./McpElicitationQuestions.ts";

const classify = (requestedSchema: unknown, mode = "form") =>
  classifyMcpElicitation({
    mode,
    requestedSchema,
    message: "How should we proceed?",
    serverLabel: "decision",
  });

describe("MCP elicitation shape", () => {
  it("keeps consent-shaped forms on the approval card", () => {
    for (const requestedSchema of [
      { type: "object", properties: {} },
      { type: "object" },
      {
        type: "object",
        properties: { approval: { type: "string", enum: ["once", "session", "always"] } },
        required: ["approval"],
      },
      {
        type: "object",
        properties: {
          approval: {
            type: "string",
            oneOf: [
              { const: "once", title: "Allow once" },
              { const: "session", title: "Allow for this session" },
            ],
          },
        },
      },
      {
        type: "object",
        properties: { persist: { type: "boolean", title: "Always allow this tool" } },
      },
    ]) {
      NodeAssert.deepEqual(classify(requestedSchema), { kind: "approval" });
    }
    NodeAssert.deepEqual(classify(undefined, "url"), { kind: "approval" });
  });

  it("asks everything else as questions and types the answers by the schema", () => {
    const shape = classify({
      type: "object",
      properties: {
        approach: {
          type: "string",
          oneOf: [
            { const: "fast", title: "Fast and loose" },
            { const: "safe", title: "Slow and safe" },
          ],
          default: "fast",
        },
        tags: { type: "array", items: { type: "string", enum: ["ui", "api"] }, minItems: 1 },
        notify: { type: "boolean" },
        retries: { type: "integer" },
        note: { type: "string" },
      },
      required: ["approach", "tags"],
    });
    NodeAssert.equal(shape.kind, "questions");
    if (shape.kind !== "questions") return;
    NodeAssert.deepEqual(
      shape.form.questions.map((question) => question.id),
      ["approach", "tags", "notify", "retries", "note"],
    );
    NodeAssert.match(shape.form.questions[0]?.question ?? "", /^decision: How should we proceed\?/);
    NodeAssert.equal(shape.form.questions[1]?.multiSelect, true);
    NodeAssert.deepEqual(
      shape.form.respond({
        approach: "safe",
        tags: ["api"],
        notify: "false",
        retries: "4",
        note: "hi",
      }),
      {
        action: "accept",
        content: { approach: "safe", tags: ["api"], notify: false, retries: 4, note: "hi" },
      },
    );
  });

  it("never answers from schema defaults and cancels a withdrawn or incomplete card", () => {
    const shape = classify({
      type: "object",
      properties: {
        approach: {
          type: "string",
          enum: ["fast", "safe"],
          default: "fast",
        },
      },
      required: ["approach"],
    });
    NodeAssert.equal(shape.kind, "questions");
    if (shape.kind !== "questions") return;
    NodeAssert.deepEqual(shape.form.respond({}), { action: "cancel" });
    NodeAssert.deepEqual(shape.form.respond(null), { action: "cancel" });
    NodeAssert.deepEqual(shape.form.respond({ approach: "bogus" }), { action: "cancel" });
  });

  it("does not guess at forms it cannot ask", () => {
    NodeAssert.deepEqual(
      classify({
        type: "object",
        properties: { target: { type: "object" } },
        required: ["target"],
      }),
      { kind: "unsupported" },
    );
  });

  it("puts the server's message on a card whose fields carry their own descriptions", () => {
    const shape = classify({
      type: "object",
      properties: { choice: { type: "string", enum: ["a", "b"], description: "Pick one" } },
    });
    NodeAssert.equal(shape.kind, "questions");
    if (shape.kind !== "questions") return;
    NodeAssert.equal(
      shape.form.questions[0]?.question,
      "decision: How should we proceed?\n\nPick one",
    );
  });
});
