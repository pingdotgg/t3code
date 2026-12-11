// Adapted from anti-slop's `require-cause-when-narrowing` (https://github.com/K-Mistele/anti-slop, MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";

import { earlierPipeSteps, effectCallName, effectMemberName } from "../effectImports.ts";

const REPLACING_OPERATORS = new Set(["mapError", "catch", "catchCause", "orElse"]);
const TAP_OPERATORS = new Set(["tapError", "tapCause", "tapErrorTag"]);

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

    /** The function whose result `node` is, when it is returned, yielded, or failed with. */
    const resultOf = (node: ESTree.Node): FunctionNode | undefined => {
      let current = node;
      let isResult = false;
      while (current.parent !== null) {
        const parent: ESTree.Node = current.parent;
        if (isFunction(parent)) {
          return isResult || (parent.type === "ArrowFunctionExpression" && parent.body === current)
            ? parent
            : undefined;
        }
        if (
          parent.type === "ReturnStatement" ||
          parent.type === "YieldExpression" ||
          effectCallName(sourceCode, parent, "Effect") === "fail"
        ) {
          isResult = true;
        } else if (
          !isResult &&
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
        let owner = resultOf(node);
        // An `Effect.gen` body runs as the effect its enclosing handler returns.
        while (
          owner?.type === "FunctionExpression" &&
          owner.generator &&
          owner.parent !== null &&
          effectCallName(sourceCode, owner.parent, "Effect") === "gen"
        ) {
          owner = resultOf(owner.parent);
        }
        if (owner === undefined || !ignoresFailure(owner)) return;

        const call = owner.parent;
        if (call?.type !== "CallExpression" || call.arguments.at(-1) !== owner) return;
        const operator = effectCallName(sourceCode, call, "Effect");
        if (operator === undefined || !REPLACING_OPERATORS.has(operator)) return;

        const alreadyTapped = earlierPipeSteps(call).some((step) => {
          const name =
            effectCallName(sourceCode, step, "Effect") ??
            effectMemberName(sourceCode, step, "Effect");
          return name !== undefined && TAP_OPERATORS.has(name);
        });
        if (alreadyTapped) return;

        context.report({ node, message: MESSAGE });
      },
    };
  },
});
