import type { OrchestrationV2TeamPeerBinding, ThreadId } from "@t3tools/contracts";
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
