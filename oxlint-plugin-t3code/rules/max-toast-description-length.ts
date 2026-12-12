import { defineRule, type ESTree } from "@oxlint/plugins";

const MAX_LENGTH = 160;

const MESSAGE = (length: number) =>
  `Toast description is ${length} characters; keep it at ${MAX_LENGTH} or fewer so it reads in full instead of clipping at four lines. Shorten the copy: keep the fact a user needs to act and drop restatements.`;

const TOAST_MANAGERS = new Set(["toastManager", "anchoredToastManager"]);
const TEMPLATE_TAGS = new Set(["gt", "msg", "part"]);
const TEXT_WRAPPERS = new Set(["gt", "m", "msg", "resolve"]);

type Node = ESTree.Node | ESTree.JSXElement["children"][number] | null | undefined;

const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();

const longer = (left: string, right: string) =>
  normalize(left).length >= normalize(right).length ? left : right;

const isStaticallyFalsy = (node: ESTree.Expression) =>
  (node.type === "Literal" && !node.value) ||
  (node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    (node.quasis[0]?.value.cooked ?? "") === "");

const staticText = (node: Node): string => {
  if (!node) return "";
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" ? node.value : "";
    case "TemplateLiteral":
      return node.quasis.map((quasi) => quasi.value.cooked ?? "").join("");
    case "TaggedTemplateExpression":
      return node.tag.type === "Identifier" && TEMPLATE_TAGS.has(node.tag.name)
        ? staticText(node.quasi)
        : "";
    case "CallExpression":
      return node.callee.type === "Identifier" &&
        TEXT_WRAPPERS.has(node.callee.name) &&
        node.arguments.length === 1
        ? staticText(node.arguments[0])
        : "";
    case "BinaryExpression":
      return node.operator === "+" ? staticText(node.left) + staticText(node.right) : "";
    case "LogicalExpression":
      if (node.operator === "&&") {
        return isStaticallyFalsy(node.left) ? "" : staticText(node.right);
      }
      return longer(staticText(node.left), staticText(node.right));
    case "ConditionalExpression":
      return longer(staticText(node.consequent), staticText(node.alternate));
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
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return staticText(node.expression);
    default:
      return "";
  }
};

const toastOptions = (node: ESTree.CallExpression) => {
  const { callee } = node;
  if (callee.type === "Identifier") {
    return callee.name === "stackedThreadToast" ? node.arguments[0] : undefined;
  }
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.object.type !== "Identifier" ||
    !TOAST_MANAGERS.has(callee.object.name) ||
    callee.property.type !== "Identifier"
  ) {
    return undefined;
  }
  if (callee.property.name === "add") return node.arguments[0];
  if (callee.property.name === "update") return node.arguments[1];
  return undefined;
};

const isDescriptionKey = (property: {
  readonly computed: boolean;
  readonly key: ESTree.PropertyKey;
}) =>
  !property.computed &&
  ((property.key.type === "Identifier" && property.key.name === "description") ||
    (property.key.type === "Literal" && property.key.value === "description"));

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: `Limit toast descriptions to ${MAX_LENGTH} characters of static text. Toasts clamp long error descriptions to four lines, so copy past ${MAX_LENGTH} risks being cut off.`,
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const options = toastOptions(node);
        if (options?.type !== "ObjectExpression") return;
        for (const property of options.properties) {
          if (property.type !== "Property" || !isDescriptionKey(property)) continue;
          const length = normalize(staticText(property.value)).length;
          if (length > MAX_LENGTH) context.report({ node: property, message: MESSAGE(length) });
        }
      },
    };
  },
});
