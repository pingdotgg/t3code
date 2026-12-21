import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import { describe, expect, it } from "vite-plus/test";

import { extractOpenCodeElicitationForm } from "./opencodeAcp.ts";

type ElicitationRequest = Parameters<NonNullable<AcpAdapterV2Flavor["extractElicitationForm"]>>[0];

const request = (properties: Record<string, unknown>): ElicitationRequest =>
  ({
    mode: "form",
    sessionId: "session-id",
    message: "Questions",
    requestedSchema: { type: "object", properties },
  }) as ElicitationRequest;

const colorQuestion = {
  type: "string",
  title: "Color preference",
  description: "Which color do you prefer?",
  oneOf: [
    { const: "red", title: "Red", description: "Choose the color red" },
    { const: "blue", title: "Blue" },
  ],
  default: "red",
};
const colorCompanion = {
  type: "string",
  title: "Color preference (other)",
  description: "Type your own answer",
  minLength: 1,
};
const multiColorQuestion = {
  type: "array",
  title: "Colors",
  description: "Which colors?",
  items: {
    anyOf: [
      { const: "red", title: "Red" },
      { const: "blue", title: "Blue" },
    ],
  },
};
const multiColorCompanion = { type: "string", description: "Add your own answer" };

describe("OpenCode ACP question form", () => {
  it("folds the custom-answer companion into its question", () => {
    const form = extractOpenCodeElicitationForm(
      request({
        q0: colorQuestion,
        q0_custom: colorCompanion,
        q1: { type: "string", title: "Notes", description: "Anything else?" },
      }),
    );

    expect(form?.questions).toEqual([
      {
        id: "q0",
        header: "Color preference",
        question: "Which color do you prefer?",
        options: [
          { label: "Red", description: "Choose the color red", value: "red" },
          { label: "Blue", description: "Blue", value: "blue" },
        ],
        allowCustomAnswer: true,
      },
      {
        id: "q1",
        header: "Notes",
        question: "Anything else?",
        options: [],
        allowCustomAnswer: true,
      },
    ]);
    expect(form?.respond({ q0: "blue", q1: "Later" })).toEqual({
      action: "accept",
      content: { q0: "blue", q1: "Later" },
    });
  });

  it("sends a free-form answer to the companion field", () => {
    const form = extractOpenCodeElicitationForm(
      request({ q0: colorQuestion, q0_custom: colorCompanion }),
    );

    expect(form?.respond({ q0: "green" })).toEqual({
      action: "accept",
      content: { q0_custom: "green" },
    });
  });

  it.each([
    ["a text-only form", { q0: { type: "string", title: "Name", description: "Who?" } }],
    ["a multi-select choice", { q0: multiColorQuestion, q0_custom: multiColorCompanion }],
  ])("leaves %s to the generic mapping", (_, properties) => {
    expect(extractOpenCodeElicitationForm(request(properties))).toBeUndefined();
  });
});
