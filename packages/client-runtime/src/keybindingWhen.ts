import type { KeybindingWhenNode } from "@t3tools/contracts/keybindings";

export type BooleanOperator = "and" | "or";

type KnownWhenContext = Readonly<Record<string, boolean>>;

function evaluatePartialWhenNode(
  node: KeybindingWhenNode,
  knownContext: KnownWhenContext,
): boolean | undefined {
  switch (node.type) {
    case "identifier":
      if (node.name === "true") return true;
      if (node.name === "false") return false;
      return Object.hasOwn(knownContext, node.name) ? knownContext[node.name] : undefined;
    case "not": {
      const value = evaluatePartialWhenNode(node.node, knownContext);
      return value === undefined ? undefined : !value;
    }
    case "and": {
      const left = evaluatePartialWhenNode(node.left, knownContext);
      if (left === false) return false;
      const right = evaluatePartialWhenNode(node.right, knownContext);
      if (right === false) return false;
      return left === true && right === true ? true : undefined;
    }
    case "or": {
      const left = evaluatePartialWhenNode(node.left, knownContext);
      if (left === true) return true;
      const right = evaluatePartialWhenNode(node.right, knownContext);
      if (right === true) return true;
      return left === false && right === false ? false : undefined;
    }
  }
}

/** False only when `whenAst` cannot match under `knownContext`; unknown keys remain possible. */
export function canWhenClauseMatch(
  whenAst: KeybindingWhenNode | undefined,
  knownContext: KnownWhenContext,
): boolean {
  return !whenAst || evaluatePartialWhenNode(whenAst, knownContext) !== false;
}

/** A condition that leaves the result of an `operator` group unchanged. */
export function neutralWhenCondition(operator: BooleanOperator): KeybindingWhenNode {
  return { type: "identifier", name: operator === "and" ? "true" : "false" };
}
