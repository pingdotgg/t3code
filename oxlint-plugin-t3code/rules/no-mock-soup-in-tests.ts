import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const TEST_FILE_PATTERN =
  /(?:\.(?:test|spec|story|testkit)\.[cm]?[jt]sx?$|[\\/](?:orchestration-v2[\\/]story|testkit)[\\/].*\.[cm]?[jt]sx?$)/u;
const VI_MOCK_METHODS = new Set(["mock", "doMock"]);
const UNUSED_STUB_IDENTIFIER = /^(?:unused|noop|stub)/i;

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

const isMemberCall = (
  node: ESTree.Node,
  objectName: string,
  propertyNames: ReadonlySet<string>,
): node is ESTree.CallExpression => {
  if (node.type !== "CallExpression") return false;
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  const member = callee.value;
  if (member.computed && member.property.type === "Identifier") return false;
  const property = getPropertyName(member.property);
  return (
    isIdentifier(unwrapExpression(member.object), objectName) &&
    Option.isSome(property) &&
    propertyNames.has(property.value)
  );
};

const isMemberProperty = (
  node: ESTree.Node,
  objectName: string,
  propertyNames: ReadonlySet<string>,
): boolean => {
  if (node.type !== "MemberExpression") return false;
  if (node.computed && node.property.type === "Identifier") return false;
  const property = getPropertyName(node.property);
  return (
    isIdentifier(unwrapExpression(node.object), objectName) &&
    Option.isSome(property) &&
    propertyNames.has(property.value)
  );
};

const isLayerServiceCall = (node: unknown): boolean => {
  const expr = unwrapExpression(node);
  return Option.isSome(expr) && isMemberCall(expr.value, "Layer", LAYER_SERVICE_CONSTRUCTORS);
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

const DIE_METHODS = new Set(["die", "dieMessage"]);
const EFFECT_FN_METHODS = new Set(["fn", "fnUntraced"]);
const EFFECT_SUCCEED_METHODS = new Set(["succeed", "sync"]);
const EFFECT_VOID_PROPS = new Set(["void", "succeedNone"]);
const STREAM_EMPTY_PROPS = new Set(["empty"]);
const PROVIDE_SERVICE_METHODS = new Set(["provideService"]);

const NON_SERVICE_OF_RECEIVERS = new Set([
  "Array",
  "BigInt64Array",
  "BigUint64Array",
  "Cause",
  "Chunk",
  "Effect",
  "Either",
  "Exit",
  "Float32Array",
  "Float64Array",
  "HashSet",
  "Int16Array",
  "Int32Array",
  "Int8Array",
  "Layer",
  "List",
  "Map",
  "NonEmptyArray",
  "Option",
  "ReadonlyArray",
  "Record",
  "RedBlackTree",
  "Result",
  "Schedule",
  "Schema",
  "Set",
  "Sink",
  "Stream",
  "Struct",
  "Tuple",
  "Uint16Array",
  "Uint32Array",
  "Uint8Array",
  "Uint8ClampedArray",
]);

const unwrapYieldExpression = (node: ESTree.Node): Option.Option<ESTree.Node> => {
  if (node.type === "YieldExpression" && node.delegate) {
    return unwrapExpression(node.argument);
  }
  return Option.some(node);
};

const unwrapSingleReturnBody = (node: ESTree.Node): Option.Option<ESTree.Node> => {
  if (node.type === "ArrowFunctionExpression") {
    if (node.body.type !== "BlockStatement") return unwrapExpression(node.body);
    if (node.body.body.length === 1 && node.body.body[0]?.type === "ReturnStatement") {
      return unwrapExpression(node.body.body[0].argument);
    }
    return Option.none();
  }
  if (node.type === "FunctionExpression" && node.body !== null && node.body.body.length === 1) {
    const stmt = node.body.body[0];
    if (stmt?.type === "ReturnStatement") {
      const arg = unwrapExpression(stmt.argument);
      if (Option.isNone(arg)) return Option.none();
      return node.generator ? unwrapYieldExpression(arg.value) : arg;
    }
    if (node.generator && stmt?.type === "ExpressionStatement") {
      const expr = unwrapExpression(stmt.expression);
      if (Option.isSome(expr) && expr.value.type === "YieldExpression" && expr.value.delegate) {
        return unwrapExpression(expr.value.argument);
      }
    }
    return Option.none();
  }
  return Option.none();
};

const unwrapEffectFn = (node: ESTree.Node): Option.Option<ESTree.Node> => {
  // Matches Effect.fn("name")(fn) and Effect.fnUntraced(fn)
  if (node.type !== "CallExpression") return Option.none();
  if (isMemberCall(node, "Effect", EFFECT_FN_METHODS) && node.arguments.length >= 1) {
    const arg = unwrapExpression(node.arguments[0]);
    if (
      Option.isSome(arg) &&
      (arg.value.type === "ArrowFunctionExpression" || arg.value.type === "FunctionExpression")
    ) {
      return arg;
    }
    return Option.none();
  }
  const innerCallee = unwrapExpression(node.callee);
  if (
    Option.isSome(innerCallee) &&
    isMemberCall(innerCallee.value, "Effect", EFFECT_FN_METHODS) &&
    node.arguments.length >= 1
  ) {
    return unwrapExpression(node.arguments[0]);
  }
  return Option.none();
};

const isDirectDieExpression = (node: ESTree.Node): boolean =>
  isMemberCall(node, "Effect", DIE_METHODS) || isMemberCall(node, "Stream", DIE_METHODS);

const isUnusedIdentifierExpr = (node: ESTree.Node): boolean => {
  if (node.type === "Identifier" && UNUSED_STUB_IDENTIFIER.test(node.name)) return true;
  if (node.type === "CallExpression") {
    const callee = unwrapExpression(node.callee);
    if (
      Option.isSome(callee) &&
      callee.value.type === "Identifier" &&
      UNUSED_STUB_IDENTIFIER.test(callee.value.name)
    ) {
      return true;
    }
  }
  return false;
};

const isTrivialConstant = (node: ESTree.Node): boolean => {
  if (node.type === "Literal") return true;
  if (node.type === "Identifier" && node.name === "undefined") return true;
  if (node.type === "ArrayExpression" && node.elements.length === 0) return true;
  if (node.type === "ObjectExpression" && node.properties.length === 0) return true;
  return false;
};

const isDirectNoopExpression = (node: ESTree.Node): boolean => {
  if (isMemberProperty(node, "Effect", EFFECT_VOID_PROPS)) return true;
  if (isMemberProperty(node, "Stream", STREAM_EMPTY_PROPS)) return true;
  if (isMemberCall(node, "Effect", new Set(["succeed"])) && node.arguments.length === 1) {
    const arg = unwrapExpression(node.arguments[0]);
    return Option.isSome(arg) && isTrivialConstant(arg.value);
  }
  return false;
};

const isEmptyFunction = (node: ESTree.Node): boolean => {
  if (node.type === "ArrowFunctionExpression") {
    if (node.body.type === "BlockStatement") return node.body.body.length === 0;
    const body = unwrapExpression(node.body);
    return Option.isSome(body) && (isTrivialConstant(body.value) || isEmptyFunction(body.value));
  }
  if (node.type === "FunctionExpression") {
    return node.body !== null && node.body.body.length === 0;
  }
  return false;
};

const classifyServiceStubProperty = (
  valueNode: unknown,
): "die" | "effect-noop" | "plain-noop" | "real" => {
  const unwrapped = unwrapExpression(valueNode);
  if (Option.isNone(unwrapped)) return "real";
  const node = unwrapped.value;

  if (node.type === "LogicalExpression" && node.operator === "??") {
    return classifyServiceStubProperty(node.right);
  }

  if (isUnusedIdentifierExpr(node) || isDirectDieExpression(node)) return "die";
  if (isDirectNoopExpression(node)) return "effect-noop";

  const effectFnBody = unwrapEffectFn(node);
  const fnNode = Option.isSome(effectFnBody) ? effectFnBody.value : node;
  if (fnNode.type === "ArrowFunctionExpression" || fnNode.type === "FunctionExpression") {
    if (
      fnNode.body !== null &&
      fnNode.body.type === "BlockStatement" &&
      fnNode.body.body.length === 1 &&
      fnNode.body.body[0]?.type === "ThrowStatement"
    ) {
      return "die";
    }
    if (isEmptyFunction(fnNode)) {
      return Option.isSome(effectFnBody) ? "effect-noop" : "plain-noop";
    }
    const ret = unwrapSingleReturnBody(fnNode);
    if (Option.isSome(ret)) {
      if (isUnusedIdentifierExpr(ret.value) || isDirectDieExpression(ret.value)) return "die";
      if (isDirectNoopExpression(ret.value)) return "effect-noop";
    }
  }

  return "real";
};

const extractServiceObjectExpression = (node: unknown): Option.Option<ESTree.ObjectExpression> => {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return Option.none();
  const expr = unwrapped.value;
  if (expr.type === "ObjectExpression") return Option.some(expr);
  if (expr.type === "CallExpression") {
    // Service.of({ ... })
    const callee = unwrapExpression(expr.callee);
    if (
      Option.isSome(callee) &&
      callee.value.type === "MemberExpression" &&
      !(callee.value.computed && callee.value.property.type === "Identifier") &&
      Option.getOrUndefined(getPropertyName(callee.value.property)) === "of" &&
      expr.arguments.length === 1
    ) {
      return extractServiceObjectExpression(expr.arguments[0]);
    }
    // Effect.succeed({ ... }) / Effect.sync(() => ({ ... }))
    if (isMemberCall(expr, "Effect", EFFECT_SUCCEED_METHODS) && expr.arguments.length === 1) {
      return extractServiceObjectExpression(expr.arguments[0]);
    }
  }
  const ret = unwrapSingleReturnBody(expr);
  if (Option.isSome(ret)) return extractServiceObjectExpression(ret.value);
  return Option.none();
};

const receiverName = (node: unknown): Option.Option<string> => {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return Option.none();
  if (unwrapped.value.type === "Identifier") return Option.some(unwrapped.value.name);
  if (
    unwrapped.value.type === "MemberExpression" &&
    !(unwrapped.value.computed && unwrapped.value.property.type === "Identifier")
  ) {
    return getPropertyName(unwrapped.value.property);
  }
  return Option.none();
};

const serviceDoubleObjectFromCall = (
  node: ESTree.CallExpression,
): Option.Option<{
  readonly object: ESTree.ObjectExpression;
  readonly explicitServiceContext: boolean;
}> => {
  if (isMemberCall(node, "Layer", LAYER_SERVICE_CONSTRUCTORS) && node.arguments.length >= 2) {
    return Option.map(extractServiceObjectExpression(node.arguments[1]), (object) => ({
      object,
      explicitServiceContext: true,
    }));
  }
  if (isMemberCall(node, "Effect", PROVIDE_SERVICE_METHODS)) {
    const implArg = node.arguments.length >= 3 ? node.arguments[2] : node.arguments[1];
    if (implArg !== undefined) {
      return Option.map(extractServiceObjectExpression(implArg), (object) => ({
        object,
        explicitServiceContext: true,
      }));
    }
  }
  const callee = unwrapExpression(node.callee);
  if (
    Option.isSome(callee) &&
    callee.value.type === "MemberExpression" &&
    !(callee.value.computed && callee.value.property.type === "Identifier") &&
    Option.getOrUndefined(getPropertyName(callee.value.property)) === "of" &&
    node.arguments.length === 1
  ) {
    const receiver = receiverName(callee.value.object);
    if (Option.isSome(receiver) && NON_SERVICE_OF_RECEIVERS.has(receiver.value)) {
      return Option.none();
    }
    const obj = unwrapExpression(node.arguments[0]);
    if (Option.isSome(obj) && obj.value.type === "ObjectExpression") {
      return Option.some({ object: obj.value, explicitServiceContext: false });
    }
  }
  return Option.none();
};

const classifyServiceDoubleBag = (
  obj: ESTree.ObjectExpression,
  explicitServiceContext: boolean,
): "die-bag" | "noop-bag" | null => {
  if (obj.properties.length === 0) return null;
  // Spreading a real service instance ({ ...realService, override }) is instrumentation, not a stub bag.
  if (obj.properties.some((prop) => prop.type === "SpreadElement")) return null;

  let dieCount = 0;
  let effectNoopCount = 0;
  let plainNoopCount = 0;
  for (const prop of obj.properties) {
    if (prop.type !== "Property") return null;
    const kind = classifyServiceStubProperty(prop.value);
    if (kind === "die") dieCount++;
    else if (kind === "effect-noop") effectNoopCount++;
    else if (kind === "plain-noop") plainNoopCount++;
  }

  const noopCount = effectNoopCount + plainNoopCount;
  if (dieCount >= 2) return "die-bag";
  if (
    dieCount >= 1 &&
    dieCount + noopCount === obj.properties.length &&
    obj.properties.length >= 2
  ) {
    return "die-bag";
  }
  if (
    obj.properties.length >= 3 &&
    dieCount + noopCount === obj.properties.length &&
    (explicitServiceContext || effectNoopCount >= 1)
  ) {
    return "noop-bag";
  }
  return null;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow vi.mock, vi.doMock, Layer.mock, Proxy service doubles, and hand-rolled stub-bag service doubles in tests; prefer Story tests, real in-memory layers, zero-mock pure unit tests, or e2e scenarios.",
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
    const inspectedObjects = new WeakSet<ESTree.ObjectExpression>();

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
        if (Option.isSome(mockCall)) {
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
          return;
        }

        const candidate = serviceDoubleObjectFromCall(node);
        if (Option.isNone(candidate) || inspectedObjects.has(candidate.value.object)) return;
        inspectedObjects.add(candidate.value.object);

        const bagKind = classifyServiceDoubleBag(
          candidate.value.object,
          candidate.value.explicitServiceContext,
        );
        if (bagKind === null) return;

        occurrenceCount++;
        if (occurrenceCount <= allowedCount) return;

        const message =
          bagKind === "die-bag"
            ? "Do not hand-roll a service stub bag with Effect.die/unused placeholders in tests. Use Story.make(...), real in-memory layers, or a narrow dependency seam instead."
            : "Do not hand-roll an empty no-op service layer double in tests as a workaround for Layer.mock. Use Story.make(...), real in-memory layers, or a narrow dependency seam instead.";

        context.report({
          node: candidate.value.object,
          message,
        });
      },
    };
  },
});
