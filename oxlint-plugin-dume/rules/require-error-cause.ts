// Adapted from anti-slop's `require-cause-when-narrowing` (https://github.com/K-Mistele/anti-slop, MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";

import { effectCallName, effectMemberName, previousPipeStep } from "../effectImports.ts";

const REPLACING_OPERATORS = new Set(["mapError", "catch", "catchCause", "orElse"]);
const TAP_OPERATORS = new Set(["tapError", "tapCause"]);

const MESSAGE =
  "This handler replaces the failure with a new error and drops the original. Take the handler's parameter and pass it as `cause`, or log it first with `Effect.tapError`.";

type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

const isFunction = (node: ESTree.Node): node is FunctionNode =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

const keepsCause = (node: ESTree.NewExpression) =>
  node.arguments.some(
    (argument) =>
      argument.type === "ObjectExpression" &&
      argument.properties.some(
        (property) =>
          property.type === "SpreadElement" ||
          (!property.computed &&
            ((property.key.type === "Identifier" && property.key.name === "cause") ||
              (property.key.type === "Literal" && property.key.value === "cause"))),
      ),
  );

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require Effect handlers that replace a failure with a new error to keep the original as `cause`.",
    },
  },
  create(context) {
    const { sourceCode } = context;

    const ignoresFailure = (handler: FunctionNode) => {
      const [parameter] = handler.params;
      if (parameter === undefined) return true;
      if (parameter.type !== "Identifier") return false;
      return sourceCode
        .getDeclaredVariables(handler)
        .some(
          (variable) =>
            variable.identifiers.some((identifier) => identifier === parameter) &&
            variable.references.length === 0,
        );
    };

    /**
     * The function `node` is the result of, and whether it got there as a failure
     * (`Effect.fail(node)` or `yield* node`) rather than as a plain returned value.
     */
    const resultOf = (
      node: ESTree.Node,
    ): { readonly owner: FunctionNode; readonly failed: boolean } | undefined => {
      let current = node;
      let returned = false;
      let failed = false;
      while (current.parent !== null) {
        const parent: ESTree.Node = current.parent;
        if (isFunction(parent)) {
          return returned ||
            failed ||
            (parent.type === "ArrowFunctionExpression" && parent.body === current)
            ? { owner: parent, failed }
            : undefined;
        }
        if (
          (parent.type === "YieldExpression" && parent.delegate) ||
          effectCallName(sourceCode, parent, "Effect") === "fail"
        ) {
          failed = true;
        } else if (parent.type === "ReturnStatement") {
          returned = true;
        } else if (
          !failed &&
          parent.type !== "ConditionalExpression" &&
          parent.type !== "LogicalExpression" &&
          parent.type !== "ParenthesizedExpression"
        ) {
          return undefined;
        }
        current = parent;
      }
      return undefined;
    };

    return {
      NewExpression(node) {
        if (keepsCause(node)) return;
        let result = resultOf(node);
        // An `Effect.gen` body runs as the effect its enclosing handler returns; only its failures count.
        while (
          result?.failed &&
          result.owner.type === "FunctionExpression" &&
          result.owner.generator &&
          result.owner.parent !== null &&
          effectCallName(sourceCode, result.owner.parent, "Effect") === "gen"
        ) {
          const outer = resultOf(result.owner.parent);
          result = outer && { owner: outer.owner, failed: true };
        }
        const owner = result?.owner;
        if (owner === undefined || owner.generator || !ignoresFailure(owner)) return;

        const call = owner.parent;
        if (call?.type !== "CallExpression" || call.arguments.at(-1) !== owner) return;
        const operator = effectCallName(sourceCode, call, "Effect");
        if (operator === undefined || !REPLACING_OPERATORS.has(operator)) return;

        const previous = previousPipeStep(call);
        const tap =
          previous === undefined
            ? undefined
            : (effectCallName(sourceCode, previous, "Effect") ??
              effectMemberName(sourceCode, previous, "Effect"));
        const alreadyTapped = tap !== undefined && TAP_OPERATORS.has(tap);
        if (alreadyTapped) return;

        context.report({ node, message: MESSAGE });
      },
    };
  },
});
