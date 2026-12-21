import type { ModelSelection, ScopedThreadRef } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { type Ref, useImperativeHandle, useState } from "react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { closeOpenPopups } from "../ui/open-popups";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { TraitsPicker } from "./TraitsPicker";
import { useSaveThreadModel } from "./useApplyThreadModelPick";

export interface SubagentModelControlsHandle {
  readonly toggle: () => void;
}

/** A running subagent's model and options. It has no composer draft, so a pick saves at once. */
export function SubagentModelControls(props: {
  readonly ref?: Ref<SubagentModelControlsHandle>;
  readonly threadRef: ScopedThreadRef;
  readonly provider: ProviderInstanceEntry;
  readonly modelSelection: ModelSelection;
  /** What the provider reports it runs, for options the saved selection leaves unset. */
  readonly reportedModelSelection: ModelSelection | null;
  /** The catalog slug for the model; providers can report a dated id or an alias. */
  readonly model: string;
}) {
  const { ref, provider, modelSelection, reportedModelSelection, model, threadRef } = props;
  const settings = useEnvironmentSettings(threadRef.environmentId);
  const saveThreadModel = useSaveThreadModel();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  useImperativeHandle(ref, () => ({
    toggle: () => {
      if (!open) closeOpenPopups();
      setOpen(!open);
    },
  }));
  const save = async (next: ModelSelection) => {
    setSaving(true);
    await saveThreadModel(threadRef, next);
    setSaving(false);
  };

  return (
    <>
      <ProviderModelPicker
        environmentId={threadRef.environmentId}
        activeInstanceId={provider.instanceId}
        model={model}
        lockedProvider={provider.driverKind}
        instanceEntries={[provider]}
        modelOptionsByInstance={
          new Map([
            [
              provider.instanceId,
              getAppModelOptionsForInstance(settings, provider, model, {
                keepHiddenSelection: true,
              }),
            ],
          ])
        }
        disabled={saving}
        open={open}
        onOpenChange={setOpen}
        onInstanceModelChange={(instanceId, nextModel) => {
          if (nextModel !== model) void save(createModelSelection(instanceId, nextModel));
        }}
      />
      <TraitsPicker
        provider={provider.driverKind}
        instanceId={provider.instanceId}
        models={provider.models}
        model={model}
        modelOptions={modelSelection.options ?? []}
        reportedModelSelection={reportedModelSelection}
        allowPromptInjectedEffort={false}
        disabled={saving}
        onModelOptionsChange={(options) =>
          void save(createModelSelection(provider.instanceId, model, options))
        }
      />
    </>
  );
}
