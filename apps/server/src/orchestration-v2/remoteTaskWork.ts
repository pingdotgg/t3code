import type { OrchestrationV2RemoteTaskChild } from "@t3tools/contracts/orchestrationV2";

/** Where the work of a task stopped in a linked environment is, as nothing brings it here. */
export const stoppedRemoteWork = (remote: OrchestrationV2RemoteTaskChild) =>
  remote.returnBranch === undefined
    ? ""
    : ` Any work it did is still in ${remote.label}, in the checkout of thread ${remote.threadId}.`;
