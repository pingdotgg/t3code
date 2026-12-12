import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const TEST_FILE_PATTERN =
  /(?:\.(?:test|spec|story)\.[cm]?[jt]sx?$|[\\/]orchestration-v2[\\/]story[\\/].*\.[cm]?[jt]sx?$)/u;
const VI_MOCK_METHODS = new Set(["mock", "doMock"]);

const readMaxOccurrences = (options: ReadonlyArray<unknown>): number => {
  const [first] = options;
  return typeof first === "object" &&
    first !== null &&
    "maxOccurrences" in first &&
    typeof first.maxOccurrences === "number"
    ? first.maxOccurrences
    : 0;
};

const mockCallName = (
  callee: unknown,
): Option.Option<{ readonly kind: "vi" | "layer"; readonly name: string }> => {
  const expression = unwrapExpression(callee);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") {
    return Option.none();
  }

  const member = expression.value;
  if (member.computed && member.property.type === "Identifier") {
    return Option.none();
  }
  const object = unwrapExpression(member.object);
  const property = getPropertyName(member.property);
  if (Option.isNone(property)) return Option.none();

  if (isIdentifier(object, "vi") && VI_MOCK_METHODS.has(property.value)) {
    return Option.some({ kind: "vi", name: `vi.${property.value}` });
  }

  if (isIdentifier(object, "Layer") && property.value === "mock") {
    return Option.some({ kind: "layer", name: "Layer.mock" });
  }

  return Option.none();
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow vi.mock, vi.doMock, and Layer.mock in new tests; prefer Story tests, real in-memory layers, zero-mock pure unit tests, or e2e scenarios.",
    },
    schema: [
      {
        type: "object",
        properties: {
          maxOccurrences: {
            type: "integer",
            minimum: 0,
            description:
              "Legacy debt ceiling for this file: occurrences beyond this count are reported.",
          },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ maxOccurrences: 0 }],
  },
  create(context) {
    if (!TEST_FILE_PATTERN.test(context.filename)) return {};

    const allowedCount = readMaxOccurrences(context.options);
    let occurrenceCount = 0;

    return {
      CallExpression(node) {
        const mockCall = mockCallName(node.callee);
        if (Option.isNone(mockCall)) return;

        occurrenceCount++;
        if (occurrenceCount <= allowedCount) return;

        const guidance =
          mockCall.value.kind === "vi"
            ? "Test pure logic with zero mocks, server flows with Story.make(...), or app flows with an e2e scenario."
            : "Use Story.make(...) or real in-memory layers instead of mocking internal services.";

        context.report({
          node: node.callee,
          message: `Do not use ${mockCall.value.name} in tests. ${guidance}`,
        });
      },
    };
  },
});
