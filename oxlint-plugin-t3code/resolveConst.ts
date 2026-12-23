import type { ESTree, SourceCode } from "@oxlint/plugins";

/** Follows a same-file `const` binding to its initializer. Returns any other node as it is. */
export function resolveConst(sourceCode: SourceCode, node: ESTree.Node): ESTree.Node {
  if (node.type !== "Identifier") return node;
  let scope = sourceCode.getScope(node);
  while (true) {
    const variable = scope.set.get(node.name);
    if (variable !== undefined) {
      const [def] = variable.defs;
      return variable.defs.length === 1 &&
        def?.type === "Variable" &&
        def.parent?.type === "VariableDeclaration" &&
        def.parent.kind === "const" &&
        def.node.type === "VariableDeclarator" &&
        def.node.id.type === "Identifier" &&
        def.node.init !== null
        ? def.node.init
        : node;
    }
    if (scope.upper === null) return node;
    scope = scope.upper;
  }
}
