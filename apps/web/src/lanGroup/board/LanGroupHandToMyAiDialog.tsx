import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  LanGroupId,
  LanGroupTask,
  ModelSelection,
  ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ProviderModelPicker } from "../../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../../components/chat/TraitsPicker";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Switch } from "../../components/ui/switch";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { type ProviderInstanceEntry, providerInstanceEntriesFor } from "../../providerInstances";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { sendLanGroupCommand } from "../client/hooks";
import { useLocalAiState } from "./localAi";

interface DialogProps {
  readonly groupId: LanGroupId;
  readonly task: LanGroupTask;
  readonly onClose: () => void;
  readonly onDone: () => void;
}

/** The models this computer's providers offer, to pick one for the task. */
interface Models {
  readonly environmentId: EnvironmentId;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
}

/**
 * "Hand to my AI" on a person's task for me (desktop): my AI takes it like any job. The model and
 * reasoning effort follow my AI's settings for the group unless I pick them for this task.
 */
export function LanGroupHandToMyAiDialog(props: DialogProps) {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  return environmentId === null ? (
    <HandToMyAi {...props} models={null} />
  ) : (
    <HandToMyAiWithModels {...props} environmentId={environmentId} />
  );
}

function HandToMyAiWithModels({
  environmentId,
  ...props
}: DialogProps & { readonly environmentId: EnvironmentId }) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null).filter(
    (entry) => entry.enabled,
  );
  return <HandToMyAi {...props} models={{ environmentId, settings, providers, entries }} />;
}

function HandToMyAi({
  groupId,
  task,
  onClose,
  onDone,
  models,
}: DialogProps & { readonly models: Models | null }) {
  const gt = useGT();
  const local = useLocalAiState();
  const [pick, setPick] = useState(false);
  const [chosen, setChosen] = useState<ModelSelection | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entries = models?.entries ?? [];
  const usable = (selection: ModelSelection | null | undefined) =>
    selection != null && entries.some((entry) => entry.instanceId === selection.instanceId)
      ? selection
      : null;
  // The picker starts from what my AI would use here, else the first model on this computer.
  const first = entries[0];
  const selection =
    usable(chosen) ??
    usable(local?.settings.groups?.find((entry) => entry.groupId === groupId)?.modelSelection) ??
    usable(local?.settings.modelSelection) ??
    (first === undefined || first.models[0] === undefined
      ? null
      : createModelSelection(first.instanceId, first.models[0].slug));
  const entry = entries.find((candidate) => candidate.instanceId === selection?.instanceId);

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await sendLanGroupCommand(groupId, {
        type: "task.assignToMyAi",
        taskId: task.id,
        aiModel: pick ? selection : null,
      });
      onDone();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Hand to my AI</T>
          </DialogTitle>
          <DialogDescription>
            {gt("Your AI takes “{title}” and starts once what it waits on is done.", {
              title: task.title,
            })}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          <div className="flex flex-col gap-3">
            <label className="flex items-center justify-between gap-3 text-sm font-medium">
              {gt("Pick the model for this task")}
              <Switch
                checked={pick}
                disabled={selection === null}
                onCheckedChange={(checked) => setPick(checked)}
              />
            </label>
            {pick && models !== null && selection !== null && entry !== undefined ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <ProviderModelPicker
                  environmentId={models.environmentId}
                  activeInstanceId={selection.instanceId}
                  model={selection.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={getCustomModelOptionsByInstance(
                    models.settings,
                    models.providers,
                    selection.instanceId,
                    selection.model,
                  )}
                  isComposerOwned={false}
                  onInstanceModelChange={(instanceId, model) =>
                    setChosen(createModelSelection(instanceId, model))
                  }
                />
                <TraitsPicker
                  provider={entry.driverKind}
                  models={entry.models}
                  model={selection.model}
                  modelOptions={selection.options ?? []}
                  allowPromptInjectedEffort={false}
                  includePlanAgent={selectsPlanAgent(selection.options)}
                  onModelOptionsChange={(options) =>
                    setChosen(createModelSelection(selection.instanceId, selection.model, options))
                  }
                />
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {gt("Your AI's settings for this group pick the model and reasoning effort.")}
              </p>
            )}
            {error !== null ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="button" disabled={submitting} onClick={() => void submit()}>
            <T context="button, gives my own group task to my AI">Hand to my AI</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
