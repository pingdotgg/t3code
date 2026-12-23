import { defineRule, type ESTree } from "@oxlint/plugins";

import { resolveConst } from "../resolveConst.ts";

const MAX_LENGTH = 200;

const MESSAGE = (length: number) =>
  `SettingsRow description is ${length} characters; keep it at ${MAX_LENGTH} or fewer so it stays two lines next to a control. Shorten the copy: keep each fact a user needs and drop restatements.`;

const SHARED_MESSAGE = (length: number) =>
  `Shared description is ${length} characters; keep it at ${MAX_LENGTH} or fewer so it stays two lines next to a settings control. Shorten the copy: keep each fact a user needs and drop restatements.`;

const MESSAGE_FUNCTIONS = new Set(["gt", "m", "messages", "msg"]);

type Node = ESTree.Node | ESTree.JSXElement["children"][number] | null | undefined;

const isMessageFunction = (node: ESTree.Node) =>
  node.type === "Identifier" && MESSAGE_FUNCTIONS.has(node.name);

const isMessageTag = (node: ESTree.Node) =>
  isMessageFunction(node) || (node.type === "CallExpression" && isMessageFunction(node.callee));

const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: `Limit SettingsRow descriptions, and shared \`*Description\` messages, to ${MAX_LENGTH} characters of static text, including translated (\`gt\`/\`msg\`) copy. The column is at most 672px, about 110 characters per line next to a dropdown, so ${MAX_LENGTH} stays two lines.`,
    },
  },
  create(context) {
    const staticText = (node: Node): string => {
      if (!node) return "";
      switch (node.type) {
        case "Literal":
          return typeof node.value === "string" ? node.value : "";
        case "TemplateLiteral":
          return node.quasis
            .map((quasi, index) => {
              const expression = node.expressions[index];
              return (quasi.value.cooked ?? "") + (expression ? staticText(expression) : "");
            })
            .join("");
        case "TaggedTemplateExpression":
          return isMessageTag(node.tag) ? staticText(node.quasi) : "";
        case "CallExpression":
          return isMessageFunction(node.callee) ? staticText(node.arguments[0]) : "";
        case "ObjectExpression":
          return node.properties
            .map((property) => (property.type === "Property" ? staticText(property.value) : ""))
            .join("");
        case "Identifier": {
          const value = resolveConst(context.sourceCode, node);
          const isDestructured =
            value.parent?.type === "VariableDeclarator" && value.parent.id.type !== "Identifier";
          return value === node || isDestructured ? "" : staticText(value);
        }
        case "JSXText":
          return node.value
            .split(/\r\n|\n|\r/u)
            .map((line, index, lines) => {
              const start = index > 0 ? line.trimStart() : line;
              return index < lines.length - 1 ? start.trimEnd() : start;
            })
            .filter(Boolean)
            .join(" ");
        case "JSXExpressionContainer":
          return node.expression.type === "JSXEmptyExpression" ? "" : staticText(node.expression);
        case "JSXElement":
        case "JSXFragment":
          return node.children.map(staticText).join("");
        case "ConditionalExpression":
        case "LogicalExpression": {
          const [left, right] =
            node.type === "ConditionalExpression"
              ? [node.consequent, node.alternate]
              : [node.left, node.right];
          const leftText = staticText(left);
          const rightText = staticText(right);
          return leftText.length >= rightText.length ? leftText : rightText;
        }
        default:
          return "";
      }
    };

    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || !node.id.name.endsWith("Description")) return;
        const init = node.init;
        const isMessage =
          (init?.type === "TaggedTemplateExpression" && isMessageTag(init.tag)) ||
          (init?.type === "CallExpression" && isMessageFunction(init.callee));
        if (!isMessage) return;
        const length = normalize(staticText(init)).length;
        if (length > MAX_LENGTH) context.report({ node, message: SHARED_MESSAGE(length) });
      },
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier" || node.name.name !== "SettingsRow") return;
        for (const attribute of node.attributes) {
          if (attribute.type !== "JSXAttribute") continue;
          if (attribute.name.type !== "JSXIdentifier" || attribute.name.name !== "description") {
            continue;
          }
          const length = normalize(staticText(attribute.value)).length;
          if (length > MAX_LENGTH) context.report({ node: attribute, message: MESSAGE(length) });
        }
      },
    };
  },
});
