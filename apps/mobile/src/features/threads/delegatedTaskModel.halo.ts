// Halo names a finished delegated task for the model that ran it ("Opus 5.5 task finished · …")
// and shows that provider's logo in place of the generic status glyph.
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { resolveSubagentMetadata } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentId, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { Atom } from "effect/reactivity";

import { formatDelegatedTaskModelSummary } from "../../lib/threadActivity";
import { useEnvironmentServerConfig } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";

const NO_THREAD = Atom.make(null);

export interface HaloDelegatedTaskModel {
  readonly label: string;
  readonly driver: string;
  readonly iconUrl: string | undefined;
}

function delegatedTaskId(item: OrchestrationV2TurnItem) {
  return item.type === "notification" &&
    item.source.kind === "delegated_task" &&
    item.source.taskIds.length === 1
    ? item.source.taskIds[0]!
    : null;
}

export function useHaloDelegatedTaskModel(
  environmentId: EnvironmentId,
  item: OrchestrationV2TurnItem,
): HaloDelegatedTaskModel | null {
  const messages = useMessages();
  const taskId = delegatedTaskId(item);
  const task = useAtomValue(
    taskId === null
      ? NO_THREAD
      : environmentThreadDetails.threadAtom(scopeThreadRef(environmentId, item.threadId)),
    (thread) => thread?.projection.subagents.find((subagent) => subagent.id === taskId) ?? null,
  );
  // A task in a linked environment runs a provider instance of that environment.
  const config = useEnvironmentServerConfig(
    task === null ? null : (task.remoteChild?.environmentId ?? environmentId),
  );
  if (task === null) return null;
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === task.providerInstanceId,
  );
  // A remote task's own driver is only a "remote" label.
  const driver = provider?.driver ?? (task.remoteChild === undefined ? task.driver : undefined);
  if (driver === undefined) return null;
  const { modelLabel, modelSlug } = resolveSubagentMetadata(
    { model: task.model, modelSelection: task.modelSelection, provider },
    messages,
  );
  const name = modelSlug === null ? providerClients.get(driver)?.label : modelLabel;
  const label = name ? formatDelegatedTaskModelSummary(item, name, messages) : null;
  return label === null ? null : { label, driver, iconUrl: provider?.iconUrl };
}
