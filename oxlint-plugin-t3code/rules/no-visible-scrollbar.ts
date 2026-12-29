import { defineRule, type ESTree } from "@oxlint/plugins";

const visible =
  /(?:^|[\s:!])(?:overflow(?:-[xy])?-scroll|scrollbar-(?:auto|thin)|\[scrollbar-width:(?:auto|thin)\])!?(?=\s|$)|(?:^|[;{\s])scrollbar-width\s*:\s*(?:auto|thin)\b/u;

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep scrollable surfaces free of visible scrollbar tracks." },
  },
  create(context) {
    function check(node: ESTree.Node, value: unknown) {
      if (typeof value !== "string") return;
      const parent = node.parent;
      const property =
        parent?.type === "Property" && parent.key.type === "Identifier" ? parent.key.name : "";
      if (visible.test(value) || (property === "scrollbarWidth" && /^(thin|auto)$/.test(value))) {
        context.report({
          node,
          message: "Use automatic overflow and keep the application scrollbar hidden.",
        });
      }
    }
    return {
      Literal(node) {
        check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked);
      },
    };
  },
});
