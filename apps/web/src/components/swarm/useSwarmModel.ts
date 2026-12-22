import { useAtomValue } from "@effect/atom-react";
import { resolveSubagentMetadata } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  formatSelectedEffort,
  formatSubagentEffort,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, ModelSelection, ScopedThreadRef, SwarmPeer } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { providersIgnoringCheckedAtAtom } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";

const selectModelSelection = (shell: EnvironmentThreadShell | null) =>
  shell?.modelSelection ?? null;

/** What an agent was added with. */
export const joinedWith = (peer: SwarmPeer): ModelSelection => ({
  instanceId: peer.providerInstanceId,
  model: peer.model,
  options: peer.options,
});

/** A model with its effort, such as "Opus 5.6 High", and the account it runs on. */
export function useModelLabel(environmentId: EnvironmentId, selection: ModelSelection | null) {
  const m = useMessages();
  const provider = useAtomValue(providersIgnoringCheckedAtAtom(environmentId), (providers) =>
    providers?.find((entry) => entry.instanceId === selection?.instanceId),
  );
  if (selection === null) return null;
  const { modelLabel, modelSlug } = resolveSubagentMetadata(
    { model: selection.model, provider },
    m,
  );
  const effort = provider
    ? formatSubagentEffort({ modelSlug, modelSelection: selection, provider })
    : formatSelectedEffort(selection);
  return {
    model: effort === null ? modelLabel : `${modelLabel} ${effort}`,
    account: provider?.displayName ?? selection.instanceId,
  };
}

/** What a member runs now: its thread knows, and `peer` tells where this client does not list it. */
export function useSwarmModel(threadRef: ScopedThreadRef, peer: SwarmPeer | undefined) {
  const current = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(threadRef),
    selectModelSelection,
  );
  return useModelLabel(threadRef.environmentId, current ?? (peer ? joinedWith(peer) : null));
}
