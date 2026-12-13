import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const INTRINSIC_ELEMENT_PATTERN = /^[a-z]/u;

// On these elements the title attribute names the embedded content for
// accessibility (and does not reliably produce a hover tooltip), so the styled
// Tooltip component is not a drop-in replacement.
const TITLE_IS_AN_ACCESSIBLE_NAME = new Set(["embed", "frame", "iframe", "math", "object"]);

function hasTitleProperty(value: ESTree.Node): boolean {
  const expression = Option.getOrNull(unwrapExpression(value));
  if (expression?.type === "ConditionalExpression") {
    return hasTitleProperty(expression.consequent) || hasTitleProperty(expression.alternate);
  }
  if (expression?.type === "LogicalExpression") {
    return (
      hasTitleProperty(expression.right) ||
      (expression.operator !== "&&" && hasTitleProperty(expression.left))
    );
  }
  if (expression?.type !== "ObjectExpression") return false;
  return expression.properties.some((property) =>
    property.type === "SpreadElement"
      ? hasTitleProperty(property.argument)
      : (!property.computed || property.key.type === "Literal") &&
        Option.getOrNull(getPropertyName(property.key)) === "title",
  );
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow the native title attribute as a tooltip on intrinsic elements; use the styled Tooltip component.",
    },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier") return;
        if (!INTRINSIC_ELEMENT_PATTERN.test(node.name.name)) return;
        if (TITLE_IS_AN_ACCESSIBLE_NAME.has(node.name.name)) return;

        for (const attribute of node.attributes) {
          const hasTitle =
            attribute.type === "JSXSpreadAttribute"
              ? hasTitleProperty(attribute.argument)
              : attribute.name.type === "JSXIdentifier" && attribute.name.name === "title";
          if (!hasTitle) continue;

          context.report({
            node: attribute,
            message:
              "Do not use the native title attribute as a tooltip. Use Tooltip + TooltipTrigger + TooltipPopup from components/ui/tooltip.",
          });
        }
      },
    };
  },
});
