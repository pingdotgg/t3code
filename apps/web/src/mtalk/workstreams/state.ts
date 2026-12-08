import { create } from "zustand";
import { createWorkstreamCommands } from "@t3tools/client-runtime/mtalk/workstreamRpc";
import type {
  EnvironmentId,
  WorkstreamDigest,
  WorkstreamEvidence,
  WorkstreamStatus,
  WorkstreamBrief,
} from "@t3tools/contracts";
import { connectionAtomRuntime } from "../../connection/runtime";
export const commands = createWorkstreamCommands(connectionAtomRuntime);
export const useWorkstreamState = create<{
  evidence: readonly WorkstreamEvidence[];
  digests: readonly WorkstreamDigest[];
  accounts: readonly string[];
  organizer: EnvironmentId | null;
  status: WorkstreamStatus | null;
  briefs: Record<string, WorkstreamBrief | null>;
  briefErrors: Record<string, boolean>;
  drafts: Record<string, string>;
  pendingTags: Record<
    string,
    { environmentId: EnvironmentId; threadId: import("@t3tools/contracts").ThreadId; name: string }
  >;
  now: number;
}>(() => ({
  evidence: [],
  digests: [],
  accounts: [],
  organizer: null,
  status: null,
  briefs: {},
  briefErrors: {},
  drafts: {},
  pendingTags: {},
  now: Date.now(),
}));
