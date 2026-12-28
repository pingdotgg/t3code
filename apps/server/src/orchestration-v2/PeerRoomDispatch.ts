import type { ProjectId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TeamPeerBinding } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";

// Server-only dispatch context. Neither operation is accepted from the wire.
export interface PeerLineage {
  readonly parentThreadId: ThreadId;
  readonly rootThreadId: ThreadId;
  readonly relationshipToParent: "peer";
}
export const PeerCreation = Context.Reference<PeerLineage | undefined>("t3/PeerCreation", {
  defaultValue: () => undefined,
});
export const PeerBinding = Context.Reference<OrchestrationV2TeamPeerBinding | undefined>(
  "t3/PeerBinding",
  { defaultValue: () => undefined },
);

export const PeerAdmission = Context.Reference<
  | {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly runId: RunId;
      readonly activeAttemptId: RunAttemptId;
      readonly branch: string | null;
      readonly worktreePath: string | null;
      readonly childPath?: string | null;
    }
  | undefined
>("t3/PeerAdmission", { defaultValue: () => undefined });
