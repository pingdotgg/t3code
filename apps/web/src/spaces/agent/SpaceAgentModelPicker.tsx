import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t2code/contracts/baseSchemas";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import { createModelSelection } from "@t2code/shared/model";
import { resolveProjectSettings } from "@t2code/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t2code/shared/usageLimits";

import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { useProjects } from "~/state/entities";
import { useSpacesFeatures } from "../spacesFeatures";

const TRIGGER_CLASSNAME =
  "min-w-0 max-w-none shrink-0 border-input bg-background font-normal text-foreground shadow-xs/5 hover:bg-accent/50 dark:bg-input/32";

/**
 * Picks the harness and model a new Spaces session starts with. It shows the model the server
 * launches when nothing is chosen and shows nothing on servers that would ignore the choice.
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
  const nowMinute = useNowMinute();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const project = useProjects().find(
    (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
  );
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const defaults = resolveProjectSettings(settings, projectId, project).settings;
  // An unchosen ask launches with the server's new-thread resolution, so show that model.
  const launch = resolveNewThreadModelSelection({
    defaultSelection: defaults.defaultModelSelection,
    fallbackSelection: defaults.fallbackModelSelection,
    providers,
    settings: defaults,
    projectId,
    now: Date.parse(`${nowMinute}:00Z`),
  });
  const active =
    value !== null &&
    entries.some((entry) => entry.instanceId === value.instanceId && entry.enabled)
      ? value
      : launch.selection;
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
