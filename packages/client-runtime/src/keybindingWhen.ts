import type { KeybindingWhenNode } from "@t3tools/contracts/keybindings";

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

/**
 * A When editor row with no variable picked yet. Parsing never yields an empty name, so it
 * cannot be mistaken for a condition someone wrote, and it must never reach a saved expression.
 */
export function unsetWhenCondition(): KeybindingWhenNode {
  return { type: "identifier", name: "" };
}

/** Drops unset rows, so they leave the result of the conditions around them unchanged. */
export function omitUnsetWhenConditions(
  node: KeybindingWhenNode | undefined,
): KeybindingWhenNode | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case "identifier":
      return node.name === "" ? undefined : node;
    case "not": {
      const inner = omitUnsetWhenConditions(node.node);
      return inner && { type: "not", node: inner };
    }
    case "and":
    case "or": {
      const left = omitUnsetWhenConditions(node.left);
      const right = omitUnsetWhenConditions(node.right);
      return left && right ? { type: node.type, left, right } : (left ?? right);
    }
  }
}
