import { defineRule, type ESTree } from "@oxlint/plugins";

interface RuleOptions {
  readonly bannedClasses?: ReadonlyArray<string>;
}

const DEFAULT_BANNED_CLASSES: ReadonlyArray<string> = ["transition-all"];
const CLASS_COMPOSERS = new Set(["cn", "clsx", "classNames", "cva", "twMerge"]);
const CLASS_VARIABLE_PATTERN = /(?:class(?:es|name|names)?|styles?|backdrop|surface)$/iu;

function extractUtility(token: string): string {
  let depth = 0;
  let start = 0;
  for (let index = 0; index < token.length; index++) {
    const ch = token[index];
    if (ch === "[" || ch === "(") depth++;
    else if (ch === "]" || ch === ")") depth--;
    else if (ch === ":" && depth === 0) {
      start = index + 1;
    }
  }
  return token.slice(start).replace(/^!|!$/gu, "");
}

function findBannedClass(raw: string, banned: ReadonlySet<string>): string | null {
  for (const token of raw.split(/\s+/u)) {
    if (!token) continue;
    const utility = extractUtility(token);
    if (banned.has(utility)) return token;
  }
  return null;
}

const isClassComposer = (node: ESTree.Node): boolean =>
  node.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  CLASS_COMPOSERS.has(node.callee.name);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow compositor-hostile Tailwind transition utilities (such as transition-all) that animate layout properties.",
    },
    schema: [
      {
        type: "object",
        properties: {
          bannedClasses: {
            type: "array",
            items: { type: "string" },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const rawOptions = (context.options[0] ?? {}) as RuleOptions;
    const banned = new Set(rawOptions.bannedClasses ?? DEFAULT_BANNED_CLASSES);
    const reported = new WeakSet<ESTree.Node>();

    const reportStringNode = (node: ESTree.Node, text: string) => {
      if (reported.has(node)) return;
      const match = findBannedClass(text, banned);
      if (!match) return;
      reported.add(node);
      context.report({
        node,
        message: `Avoid "${match}": animating every CSS property triggers layout and paint work. Target compositor-friendly properties instead (for example transition-opacity, transition-colors, or transition-[transform,opacity]).`,
      });
    };

    const inspectExpression = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) inspectExpression(item);
        return;
      }
      const expr = node as ESTree.Node;
      switch (expr.type) {
        case "Literal":
          if (typeof expr.value === "string") reportStringNode(expr, expr.value);
          return;
        case "TemplateLiteral":
          for (const quasi of expr.quasis) {
            reportStringNode(quasi, quasi.value.cooked ?? quasi.value.raw);
          }
          for (const nested of expr.expressions) inspectExpression(nested);
          return;
        case "JSXExpressionContainer":
          inspectExpression(expr.expression);
          return;
        case "ConditionalExpression":
          inspectExpression(expr.consequent);
          inspectExpression(expr.alternate);
          return;
        case "LogicalExpression":
          inspectExpression(expr.left);
          inspectExpression(expr.right);
          return;
        case "ArrayExpression":
          for (const element of expr.elements) inspectExpression(element);
          return;
        case "ObjectExpression":
          for (const prop of expr.properties) {
            if (prop.type === "Property") {
              inspectExpression(prop.key);
              inspectExpression(prop.value);
            } else if (prop.type === "SpreadElement") {
              inspectExpression(prop.argument);
            }
          }
          return;
        case "CallExpression":
          if (isClassComposer(expr)) {
            for (const arg of expr.arguments) inspectExpression(arg);
          }
          return;
        case "BinaryExpression":
          if (expr.operator === "+") {
            inspectExpression(expr.left);
            inspectExpression(expr.right);
          }
          return;
        default:
          return;
      }
    };

    return {
      JSXAttribute(node) {
        if (node.name.type !== "JSXIdentifier" || node.name.name !== "className") return;
        inspectExpression(node.value);
      },
      CallExpression(node) {
        if (!isClassComposer(node)) return;
        for (const arg of node.arguments) inspectExpression(arg);
      },
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || !CLASS_VARIABLE_PATTERN.test(node.id.name)) return;
        inspectExpression(node.init);
      },
    };
  },
});
