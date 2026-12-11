import { defineRule, type ESTree } from "@oxlint/plugins";

const MESSAGE =
  "Use atomCommandFailureMessage(result, resolve) instead of converting a squashed failure to a string, so tagged error class names like PeerLinkError are not shown to users.";

function isSquashCall(node: ESTree.Node | null | undefined): boolean {
  if (!node || node.type !== "CallExpression") return false;
  if (node.callee.type === "Identifier") {
    return node.callee.name === "squashAtomCommandFailure";
  }
  if (
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "Cause" &&
    node.callee.property.type === "Identifier" &&
    node.callee.property.name === "squash"
  ) {
    return true;
  }
  return false;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow converting squashAtomCommandFailure(...) or Cause.squash(...) directly to a string; use atomCommandFailureMessage instead so tagged error class names are not leaked to users.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "String" &&
          node.arguments.length === 1 &&
          isSquashCall(node.arguments[0])
        ) {
          context.report({ node, message: MESSAGE });
          return;
        }
        if (
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.property.type === "Identifier" &&
          node.callee.property.name === "toString" &&
          isSquashCall(node.callee.object)
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
      TemplateLiteral(node) {
        for (const expression of node.expressions) {
          if (isSquashCall(expression)) {
            context.report({ node: expression, message: MESSAGE });
          }
        }
      },
    };
  },
});
