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

const LAYER_SERVICE_CONSTRUCTORS = new Set(["succeed", "sync", "effect"]);

const isLayerServiceCall = (node: unknown): boolean => {
  if (typeof node !== "object" || node === null || !("type" in node)) return false;
  if (node.type !== "CallExpression" || !("callee" in node)) return false;
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  const member = callee.value;
  if (member.computed && member.property.type === "Identifier") return false;
  const property = getPropertyName(member.property);
  return (
    isIdentifier(unwrapExpression(member.object), "Layer") &&
    Option.isSome(property) &&
    LAYER_SERVICE_CONSTRUCTORS.has(property.value)
  );
};

const containsEffectFailureOrThrow = (node: unknown): boolean => {
  if (typeof node !== "object" || node === null) return false;
  if (Array.isArray(node)) return node.some(containsEffectFailureOrThrow);
  if (!("type" in node)) return false;
  if (node.type === "ThrowStatement") return true;
  if (node.type === "CallExpression" && "callee" in node) {
    const callee = unwrapExpression(node.callee);
    if (
      Option.isSome(callee) &&
      callee.value.type === "MemberExpression" &&
      !(callee.value.computed && callee.value.property.type === "Identifier")
    ) {
      const prop = getPropertyName(callee.value.property);
      if (
        isIdentifier(unwrapExpression(callee.value.object), "Effect") &&
        Option.isSome(prop) &&
        (prop.value === "die" || prop.value === "dieMessage" || prop.value === "fail")
      ) {
        return true;
      }
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    if (containsEffectFailureOrThrow(value)) return true;
  }
  return false;
};

const isProxyServiceDouble = (node: {
  readonly callee: unknown;
  readonly arguments: ReadonlyArray<unknown>;
  readonly parent?: unknown;
}): boolean => {
  if (!isIdentifier(unwrapExpression(node.callee), "Proxy")) return false;
  const target = unwrapExpression(node.arguments[0]);
  if (
    isLayerServiceCall(node.parent) &&
    Option.isSome(target) &&
    target.value.type === "ObjectExpression"
  ) {
    return true;
  }
  const handler = unwrapExpression(node.arguments[1]);
  if (Option.isNone(handler) || handler.value.type !== "ObjectExpression") return false;
  return handler.value.properties.some((prop) => {
    if (prop.type !== "Property") return false;
    if (prop.computed && prop.key.type === "Identifier") return false;
    const key = getPropertyName(prop.key);
    return Option.isSome(key) && key.value === "get" && containsEffectFailureOrThrow(prop.value);
  });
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
      NewExpression(node) {
        if (!isProxyServiceDouble(node)) return;

        occurrenceCount++;
        if (occurrenceCount <= allowedCount) return;

        context.report({
          node,
          message:
            "Do not use a Proxy service double in tests. Use Story.make(...) or real in-memory layers instead of mocking internal services.",
        });
      },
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
