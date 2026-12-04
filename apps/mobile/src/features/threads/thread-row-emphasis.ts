import type { ThreadListV2Status } from "./threadListV2";

export function shouldRecedeThreadRow(input: {
  readonly status: ThreadListV2Status;
  readonly selected: boolean;
  readonly isUnread?: boolean;
  readonly isWoke?: boolean;
}): boolean {
  if (input.selected || input.status === "input" || input.status === "request") return false;
  if (input.status === "working" || input.status === "waiting") return true;
  if (input.status === "ready") return !input.isUnread && !input.isWoke;
  return false;
}

export function shouldFadeThreadRow(input: {
  readonly status: ThreadListV2Status;
  readonly selected: boolean;
}): boolean {
  return !input.selected && (input.status === "working" || input.status === "waiting");
}
