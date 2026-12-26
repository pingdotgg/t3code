import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";

/**
 * Whether `rows` belong to the same attempts under `next` as under `previous`. Each tool updates
 * its node as it starts and ends, but a row's attempt depends only on where nodes sit in the tree.
 */
export function nodesKeepAttempts(
  previous: ReadonlyArray<OrchestrationV2ExecutionNode> | undefined,
  next: ReadonlyArray<OrchestrationV2ExecutionNode> | undefined,
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): boolean {
  if (previous === next) return true;
  if (previous === undefined || next === undefined || next.length < previous.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    const before = previous[index]!;
    const node = next[index]!;
    if (
      before !== node &&
      (before.id !== node.id ||
        before.rootNodeId !== node.rootNodeId ||
        before.parentNodeId !== node.parentNodeId)
    ) {
      return false;
    }
  }
  if (next.length === previous.length) return true;
  // A row or node can arrive before the node it names, which then completes its path to an attempt.
  const added = new Set(next.slice(previous.length).map((node) => node.id));
  return !(
    rows.some(({ item }) => item.nodeId !== null && added.has(item.nodeId)) ||
    previous.some((node) => node.parentNodeId !== null && added.has(node.parentNodeId))
  );
}
