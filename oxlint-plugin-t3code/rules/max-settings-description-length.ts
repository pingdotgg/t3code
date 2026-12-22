import { defineRule, type ESTree } from "@oxlint/plugins";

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
    const constants = new Map<string, ESTree.Node | null>();
    const descriptions: Array<ESTree.JSXAttribute> = [];
    const sharedDescriptions: Array<ESTree.VariableDeclarator> = [];

    const staticText = (node: Node, seen: ReadonlySet<string> = new Set()): string => {
      if (!node) return "";
      switch (node.type) {
        case "Literal":
          return typeof node.value === "string" ? node.value : "";
        case "TemplateLiteral":
          return node.quasis
            .map((quasi, index) => {
              const expression = node.expressions[index];
              return (quasi.value.cooked ?? "") + (expression ? staticText(expression, seen) : "");
            })
            .join("");
        case "TaggedTemplateExpression":
          return isMessageTag(node.tag) ? staticText(node.quasi, seen) : "";
        case "CallExpression":
          return isMessageFunction(node.callee) ? staticText(node.arguments[0], seen) : "";
        case "ObjectExpression":
          return node.properties
            .map((property) =>
              property.type === "Property" ? staticText(property.value, seen) : "",
            )
            .join("");
        case "Identifier": {
          const value = constants.get(node.name);
          if (!value || seen.has(node.name)) return "";
          return staticText(value, new Set([...seen, node.name]));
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
          return node.expression.type === "JSXEmptyExpression"
            ? ""
            : staticText(node.expression, seen);
        case "JSXElement":
        case "JSXFragment":
          return node.children.map((child) => staticText(child, seen)).join("");
        case "ConditionalExpression":
        case "LogicalExpression": {
          const [left, right] =
            node.type === "ConditionalExpression"
              ? [node.consequent, node.alternate]
              : [node.left, node.right];
          const leftText = staticText(left, seen);
          const rightText = staticText(right, seen);
          return leftText.length >= rightText.length ? leftText : rightText;
        }
        default:
          return "";
      }
    };

    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || !node.init) return;
        constants.set(node.id.name, constants.has(node.id.name) ? null : node.init);
        const init = node.init;
        const isMessage =
          (init.type === "TaggedTemplateExpression" && isMessageTag(init.tag)) ||
          (init.type === "CallExpression" && isMessageFunction(init.callee));
        if (isMessage && node.id.name.endsWith("Description")) sharedDescriptions.push(node);
      },
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier" || node.name.name !== "SettingsRow") return;
        for (const attribute of node.attributes) {
          if (attribute.type !== "JSXAttribute") continue;
          if (attribute.name.type !== "JSXIdentifier" || attribute.name.name !== "description") {
            continue;
          }
          descriptions.push(attribute);
        }
      },
      "Program:exit"() {
        for (const attribute of descriptions) {
          const length = normalize(staticText(attribute.value)).length;
          if (length > MAX_LENGTH) context.report({ node: attribute, message: MESSAGE(length) });
        }
        for (const declarator of sharedDescriptions) {
          const length = normalize(staticText(declarator.init)).length;
          if (length > MAX_LENGTH) {
            context.report({ node: declarator, message: SHARED_MESSAGE(length) });
          }
        }
      },
    };
  },
});
