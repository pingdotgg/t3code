import {
  applyModelTierEdit,
  MODEL_TIER_PROBLEM_MESSAGES,
  MODEL_TIER_STATE_MESSAGES,
  modelTierDraftProblem,
  modelTierSetup,
  modelTierState,
  type ModelTierEdit,
  type ModelTierSource,
} from "@t3tools/client-runtime/model-router-settings";
import {
  findModelTier,
  MODEL_TIER_DESCRIPTION_MAX_LENGTH,
  MODEL_TIER_NAME_MAX_LENGTH,
  type EnvironmentId,
  type ModelTier,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";

export type ModelTierDialogMode =
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly tier: ModelTier };

export function ModelTierDialog({
  mode,
  environmentId,
  source,
  onClose,
}: {
  readonly mode: ModelTierDialogMode;
  readonly environmentId: EnvironmentId;
  readonly source: ModelTierSource;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const settings = useEnvironmentSettings(environmentId);
  const { tiers } = settings.modelRouter;
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [draft, setDraft] = useState<ModelTier>(() =>
    mode.kind === "edit" ? mode.tier : { name: "", description: "", modelSelection: null },
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const editing = mode.kind === "edit" ? mode.tier.name : undefined;
  const gone = !saving && editing !== undefined && findModelTier(tiers, editing) === undefined;
  const problem = attempted ? modelTierDraftProblem(draft, tiers, editing) : undefined;
  const nameProblem = problem?.startsWith("name") ? problem : undefined;
  const descriptionProblem = problem?.startsWith("description") ? problem : undefined;

  const selection = draft.modelSelection;
  const state = modelTierState(draft, source);
  const instanceEntries = providerInstanceEntriesFor(source.providers, settings, null);
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === selection?.instanceId);
  const pickerInstanceId =
    selection?.instanceId ??
    instanceEntries.find((entry) => entry.enabled)?.instanceId ??
    ("" as ProviderInstanceId);

  const submit = async () => {
    setAttempted(true);
    const edit: ModelTierEdit =
      editing === undefined
        ? { kind: "add", tier: draft }
        : { kind: "replace", name: editing, tier: draft };
    const result = applyModelTierEdit(tiers, edit, source.providers);
    if ("problem" in result) {
      setFailure(
        result.problem === "too-many-tiers" ? m(MODEL_TIER_PROBLEM_MESSAGES[result.problem]) : null,
      );
      return;
    }
    setSaving(true);
    setFailure(null);
    const saved = await save({
      environmentId,
      input: { patch: { modelRouter: { tiers: result.tiers } } },
    });
    setSaving(false);
    if (saved._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(saved.cause, m));
      return;
    }
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {mode.kind === "add" ? gt`Add a tier` : gt`Edit ${{ tier: mode.tier.name }}`}
          </DialogTitle>
          <DialogDescription>
            <T>Agents read the name and description to decide which subagents use this tier.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <label className="grid gap-1.5 text-sm">
              <span className="font-medium">
                <T>Name</T>
              </span>
              <Input
                value={draft.name}
                maxLength={MODEL_TIER_NAME_MAX_LENGTH}
                autoComplete="off"
                spellCheck={false}
                placeholder={gt`quick-fixes`}
                aria-invalid={nameProblem !== undefined}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, name: event.target.value }))
                }
              />
              {nameProblem ? (
                <Problem>{m(MODEL_TIER_PROBLEM_MESSAGES[nameProblem])}</Problem>
              ) : null}
            </label>
            <label className="grid gap-1.5 text-sm">
              <span className="font-medium">
                <T>When to use it</T>
              </span>
              <Textarea
                value={draft.description}
                rows={3}
                maxLength={MODEL_TIER_DESCRIPTION_MAX_LENGTH}
                placeholder={gt`Renames, formatting, lint fixes, and quick lookups.`}
                aria-invalid={descriptionProblem !== undefined}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, description: event.target.value }))
                }
              />
              {descriptionProblem ? (
                <Problem>{m(MODEL_TIER_PROBLEM_MESSAGES[descriptionProblem])}</Problem>
              ) : null}
            </label>
            <div className="grid gap-1.5 text-sm">
              <span className="font-medium">
                <T>Model</T>
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <ProviderModelPicker
                  environmentId={environmentId}
                  disabled={saving}
                  activeInstanceId={pickerInstanceId}
                  model={selection?.model ?? ""}
                  lockedProvider={null}
                  instanceEntries={instanceEntries}
                  modelOptionsByInstance={getCustomModelOptionsByInstance(
                    settings,
                    source.providers,
                    selection?.instanceId,
                    selection?.model,
                  )}
                  isComposerOwned={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  // The picker names the first model when the saved one is gone.
                  {...(selection === null
                    ? { triggerLabel: gt`Choose a model` }
                    : state === "model-unavailable" || activeEntry === undefined
                      ? { triggerLabel: modelTierSetup(selection, source.providers).model }
                      : {})}
                  onInstanceModelChange={(instanceId, model) =>
                    setDraft((current) => ({
                      ...current,
                      modelSelection: pickModelSelection(current.modelSelection, instanceId, model),
                    }))
                  }
                />
                {selection !== null && activeEntry !== undefined ? (
                  <TraitsPicker
                    provider={activeEntry.driverKind}
                    models={activeEntry.models}
                    model={selection.model}
                    modelOptions={selection.options ?? []}
                    allowPromptInjectedEffort={false}
                    includePlanAgent={selectsPlanAgent(selection.options)}
                    disabled={saving}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    onModelOptionsChange={(options) =>
                      setDraft((current) => ({
                        ...current,
                        modelSelection: createModelSelection(
                          selection.instanceId,
                          selection.model,
                          options,
                        ),
                      }))
                    }
                  />
                ) : null}
              </div>
              {state === "ready" ? null : (
                <p className="text-xs text-muted-foreground">
                  {m(MODEL_TIER_STATE_MESSAGES[state])}
                </p>
              )}
            </div>
            {gone ? <Problem>{m(MODEL_TIER_PROBLEM_MESSAGES["tier-gone"])}</Problem> : null}
            {failure !== null ? <Problem>{failure}</Problem> : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={saving || gone} aria-busy={saving}>
            {mode.kind === "edit" ? <T>Save</T> : <T>Add tier</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function Problem({ children }: { readonly children: string }) {
  return (
    <span role="alert" className="text-xs text-destructive-foreground">
      {children}
    </span>
  );
}
