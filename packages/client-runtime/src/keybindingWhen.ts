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

// Tracked by identity: the text "true" or "false" cannot tell an unset row from a literal someone wrote.
const unsetConditions = new WeakSet<KeybindingWhenNode>();

/** A new row with no variable picked yet. `settleUnsetConditions` gives it its value. */
export function unsetWhenCondition(value = true): KeybindingWhenNode {
  const node: KeybindingWhenNode = { type: "identifier", name: value ? "true" : "false" };
  unsetConditions.add(node);
  return node;
}

function isUnset(node: KeybindingWhenNode): boolean {
  switch (node.type) {
    case "identifier":
      return unsetConditions.has(node);
    case "not":
      return isUnset(node.node);
    case "and":
    case "or":
      return isUnset(node.left) && isUnset(node.right);
  }
}

function fillUnset(node: KeybindingWhenNode, value: boolean): KeybindingWhenNode {
  switch (node.type) {
    case "identifier":
      return unsetWhenCondition(value);
    case "not":
      return { type: "not", node: fillUnset(node.node, !value) };
    case "and":
    case "or":
      return {
        type: node.type,
        left: fillUnset(node.left, value),
        right: fillUnset(node.right, value),
      };
  }
}

/** Gives unset rows the value that leaves the other conditions' result unchanged. */
export function settleUnsetConditions(node: KeybindingWhenNode): KeybindingWhenNode {
  if (isUnset(node)) return fillUnset(node, true);
  switch (node.type) {
    case "identifier":
      return node;
    case "not":
      return { type: "not", node: settleUnsetConditions(node.node) };
    case "and":
    case "or": {
      const settleSide = (side: KeybindingWhenNode) =>
        isUnset(side) ? fillUnset(side, node.type === "and") : settleUnsetConditions(side);
      return { type: node.type, left: settleSide(node.left), right: settleSide(node.right) };
    }
  }
}
