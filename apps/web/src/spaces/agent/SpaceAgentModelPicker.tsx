import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ModelSelection, ProjectId } from "@t2code/contracts";
import { createModelSelection } from "@t2code/shared/model";

import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { scheduledTaskDefaultModel } from "~/components/settings/scheduledTasksSettings.logic";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { useProjects } from "~/state/entities";
import { useSpacesFeatures } from "../spacesFeatures";

const TRIGGER_CLASSNAME =
  "min-w-0 max-w-none shrink-0 border-input bg-background font-normal text-foreground shadow-xs/5 hover:bg-accent/50 dark:bg-input/32";

/**
 * Picks the harness and model a new Spaces session starts with. It starts on the project's default
 * and shows nothing on servers that would ignore the choice.
 */
export function SpaceAgentModelPicker({
  environmentId,
  projectId,
  value,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly value: ModelSelection | null;
  readonly disabled?: boolean;
  readonly onChange: (next: ModelSelection) => void;
}) {
  const supported = useSpacesFeatures(environmentId).agentAskModel === true;
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const project = useProjects().find(
    (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
  );
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const active =
    value !== null &&
    entries.some((entry) => entry.instanceId === value.instanceId && entry.enabled)
      ? value
      : scheduledTaskDefaultModel(settings, project ?? null, entries);
  if (!supported || active === null) return null;
  return (
    <ProviderModelPicker
      environmentId={environmentId}
      disabled={disabled === true}
      activeInstanceId={active.instanceId}
      model={active.model}
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={getCustomModelOptionsByInstance(
        settings,
        providers,
        active.instanceId,
        active.model,
      )}
      isComposerOwned={false}
      triggerClassName={TRIGGER_CLASSNAME}
      onInstanceModelChange={(instanceId, model) =>
        onChange(createModelSelection(instanceId, model))
      }
    />
  );
}
