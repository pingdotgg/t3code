import type { RunId } from "@t3tools/contracts/baseSchemas";

export function canRenderForkButton(input: {
  readonly canOperate: boolean;
  readonly canFork?: boolean;
  readonly runId: RunId | null;
}): boolean {
  return input.canOperate && input.canFork !== false && input.runId !== null;
}
