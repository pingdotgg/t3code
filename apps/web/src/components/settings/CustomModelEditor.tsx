import { PlusIcon, XIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState, type SetStateAction } from "react";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  type CustomModelDraft,
  definitionFromDraft,
  type DescriptorPreset,
  draftFromDefinition,
  type EditorChoice,
  type EditorDescriptor,
  emptyEditorChoice,
  optionPresets,
  optionSources,
  unusedOptionPresets,
  validateDraft,
  withChoice,
  withCopiedOptions,
  withNewOption,
  withOption,
  withOptionPreset,
  withoutOption,
} from "@t3tools/client-runtime/custom-model-editor";
import type { CustomModelDefinition } from "@t3tools/shared/model";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
  DialogPopup,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";

const CUSTOM_ID_VALUE = "__custom__";
const START_FROM_NONE = "__none__";

interface CustomModelEditorProps {
  readonly instanceId: string;
  readonly driverKind: ProviderDriverKind | null;
  readonly entry: CustomModelDefinition;
  readonly builtInModels: ReadonlyArray<ServerProviderModel>;
  /** Settles once the save has landed or failed. */
  readonly onSave: (next: CustomModelDefinition) => Promise<void>;
  readonly onCancel: () => void;
  readonly onDraftChange: () => void;
}

export function CustomModelEditor({
  instanceId,
  driverKind,
  entry,
  builtInModels,
  onSave,
  onCancel,
  onDraftChange,
}: CustomModelEditorProps) {
  const gt = useGT();
  const m = useMessages();
  const [initialDraft] = useState(() => draftFromDefinition(entry));
  const [draft, setDraft] = useState<CustomModelDraft>(initialDraft);
  const [confirming, setConfirming] = useState(false);
  const requestClose = () => {
    if (JSON.stringify(initialDraft) === JSON.stringify(draft)) onCancel();
    else setConfirming(true);
  };
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const updateDraft = (next: SetStateAction<CustomModelDraft>) => {
    setConfirming(false);
    onDraftChange();
    setDraft(next);
  };
  const updateOptions = (next: (draft: CustomModelDraft) => CustomModelDraft) => {
    setError(null);
    updateDraft(next);
  };
  const presets = optionPresets(driverKind, m);
  const startFromCandidates = optionSources(builtInModels);
  const domId = (suffix: string) => `provider-instance-${instanceId}-custom-model-${suffix}`;

  const updateDescriptor = (key: string, patch: Partial<EditorDescriptor>) =>
    updateOptions((current) => withOption(current, key, patch));
  const updateChoice = (descriptorKey: string, choiceKey: string, patch: Partial<EditorChoice>) =>
    updateOptions((current) => withChoice(current, descriptorKey, choiceKey, patch));
  const removeDescriptor = (key: string) => updateOptions((current) => withoutOption(current, key));
  const addDescriptor = (preset: DescriptorPreset | null) =>
    updateOptions((current) => withNewOption(current, preset).draft);

  const applyPresetId = (descriptor: EditorDescriptor, value: string | null) => {
    if (value === null) return;
    const preset = presets.find((candidate) => candidate.id === value);
    if (preset === undefined && value !== CUSTOM_ID_VALUE) return;
    updateOptions((current) => withOptionPreset(current, descriptor.key, preset ?? null));
  };

  const handleStartFrom = (slug: string | null) => {
    if (slug === null || slug === START_FROM_NONE) return;
    const model = startFromCandidates.find((candidate) => candidate.slug === slug);
    if (model) updateOptions((current) => withCopiedOptions(current, model, driverKind));
  };

  const handleSave = async () => {
    if (isSaving) return;
    const problem = validateDraft(draft, m);
    if (problem) {
      setError(problem);
      return;
    }
    setIsSaving(true);
    await onSave(definitionFromDraft(draft));
    setIsSaving(false);
  };

  const idSelectValue = (descriptor: EditorDescriptor) =>
    presets.some((preset) => preset.id === descriptor.id) ? descriptor.id : CUSTOM_ID_VALUE;

  const renderChoice = (descriptor: EditorDescriptor, choice: EditorChoice) => (
    <div key={choice.key} className="flex flex-wrap items-center gap-2">
      <Input
        size="compact"
        value={choice.id}
        onChange={(event) => updateChoice(descriptor.key, choice.key, { id: event.target.value })}
        placeholder={gt({ context: "placeholder for a choice's stored value" })`value`}
        font="mono"
        className="w-28"
        spellCheck={false}
        aria-label={gt`Choice value`}
      />
      <Input
        size="compact"
        value={choice.label}
        onChange={(event) =>
          updateChoice(descriptor.key, choice.key, { label: event.target.value })
        }
        placeholder={gt({ context: "noun, display name" })`Label`}
        className="min-w-24 flex-1"
        aria-label={gt`Choice label`}
      />
      <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Switch
          size="sm"
          checked={choice.isDefault}
          onCheckedChange={(checked) =>
            updateChoice(descriptor.key, choice.key, { isDefault: checked })
          }
          aria-label={gt`Default choice`}
        />
        {gt({ context: "marks the default choice" })`Default`}
      </label>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Remove choice`}
            onClick={() =>
              updateDescriptor(descriptor.key, {
                choices: descriptor.choices.filter((candidate) => candidate.key !== choice.key),
              })
            }
          />
        }
        label={gt`Remove choice`}
      >
        <XIcon />
      </SharedTooltipTrigger>
    </div>
  );

  const renderDescriptor = (descriptor: EditorDescriptor, index: number) => (
    <div key={descriptor.key} className="flex flex-col gap-2 border-t border-border/60 pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-14 shrink-0 text-xs text-muted-foreground">
          {gt`Option ${{ number: index + 1 }}`}
        </span>
        {presets.length > 0 ? (
          <Select
            value={idSelectValue(descriptor)}
            onValueChange={(value) => applyPresetId(descriptor, value)}
          >
            <SelectTrigger size="compact" className="w-40" aria-label={gt`Option id`}>
              <SelectValue>
                {idSelectValue(descriptor) === CUSTOM_ID_VALUE ? gt`Custom…` : descriptor.id}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {presets.map((preset) => (
                <SelectItem key={preset.id} value={preset.id}>
                  <span className="flex items-baseline gap-2">
                    <code className="font-mono text-xs">{preset.id}</code>
                    <span className="text-muted-foreground">{preset.label}</span>
                  </span>
                </SelectItem>
              ))}
              <SelectItem value={CUSTOM_ID_VALUE}>
                <T>Custom…</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        ) : null}
        {idSelectValue(descriptor) === CUSTOM_ID_VALUE ? (
          <Input
            size="compact"
            value={descriptor.id}
            onChange={(event) => updateDescriptor(descriptor.key, { id: event.target.value })}
            placeholder="optionId"
            font="mono"
            className="w-36"
            spellCheck={false}
            aria-label={gt`Option id`}
          />
        ) : null}
        <Input
          size="compact"
          value={descriptor.label}
          onChange={(event) => updateDescriptor(descriptor.key, { label: event.target.value })}
          placeholder={gt({ context: "noun, display name" })`Label`}
          className="min-w-24 flex-1"
          aria-label={gt`Option label`}
        />
        <Select
          value={descriptor.type}
          onValueChange={(value) =>
            updateDescriptor(descriptor.key, { type: value === "boolean" ? "boolean" : "select" })
          }
        >
          <SelectTrigger size="compact" className="w-24" aria-label={gt`Option type`}>
            <SelectValue>
              {descriptor.type === "boolean"
                ? gt({ context: "noun, on/off option type" })`Toggle`
                : gt`Choices`}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="select">
              <T>Choices</T>
            </SelectItem>
            <SelectItem value="boolean">
              {gt({ context: "noun, on/off option type" })`Toggle`}
            </SelectItem>
          </SelectPopup>
        </Select>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Remove option ${{ number: index + 1 }}`}
              onClick={() => removeDescriptor(descriptor.key)}
            />
          }
          label={gt`Remove option`}
        >
          <XIcon />
        </SharedTooltipTrigger>
      </div>
      {descriptor.type === "select" ? (
        <div className="flex flex-col gap-1.5 sm:pl-16">
          {descriptor.choices.map((choice) => renderChoice(descriptor, choice))}
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="self-start"
            onClick={() =>
              updateDescriptor(descriptor.key, {
                choices: [...descriptor.choices, emptyEditorChoice()],
              })
            }
          >
            <PlusIcon />
            <T>Add choice</T>
          </Button>
        </div>
      ) : null}
    </div>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          if (confirming) setConfirming(false);
          else requestClose();
        }
      }}
    >
      <DialogPopup className="max-w-2xl" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            <T>Edit name and options</T>
          </DialogTitle>
          <DialogDescription>
            <code className="break-all">{draft.slug}</code>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div
            className="flex flex-col gap-5"
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key !== "Enter" || event.repeat) return;
              if (!(event.target instanceof HTMLInputElement) || event.target.type !== "text")
                return;
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor={domId("name")}>
                <T>Display name</T>
              </Label>
              <Input
                id={domId("name")}
                size="sm"
                autoFocus
                value={draft.name}
                onChange={(event) =>
                  updateDraft((current) => ({ ...current, name: event.target.value }))
                }
                placeholder={draft.slug}

                spellCheck={false}
              />
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">
                  <T>Options shown in the composer</T>
                </span>
                {startFromCandidates.length > 0 ? (
                  <Select value={START_FROM_NONE} onValueChange={handleStartFrom}>
                    <SelectTrigger
                      size="compact"
                      className="w-44"
                      aria-label={gt`Copy options from a built-in model`}
                    >
                      <SelectValue>
                        <T>Copy from…</T>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {startFromCandidates.map((model) => (
                        <SelectItem key={model.slug} value={model.slug}>
                          {model.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : null}
              </div>
              {draft.descriptors.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No custom options. The composer uses the provider's default options.</T>
                </p>
              ) : null}
              {draft.descriptors.map(renderDescriptor)}
              <div className="flex flex-wrap gap-2">
                {unusedOptionPresets(draft, presets).map((preset) => (
                  <Button
                    key={preset.id}
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => addDescriptor(preset)}
                  >
                    <PlusIcon />
                    {preset.label}
                  </Button>
                ))}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => addDescriptor(null)}
                >
                  <PlusIcon />
                  <T>Custom option</T>
                </Button>
              </div>
            </div>

            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {confirming ? (
            <>
              <Button key="discard" size="sm" variant="destructive-outline" onClick={onCancel}>
                <T>Discard</T>
              </Button>
              <Button key="keep" autoFocus size="sm" onClick={() => setConfirming(false)}>
                <T>Keep editing</T>
              </Button>
            </>
          ) : (
            <>
              <Button key="cancel" size="sm" variant="ghost" onClick={requestClose}>
                <T>Cancel</T>
              </Button>
              <Button size="sm" disabled={isSaving} onClick={handleSave}>
                {isSaving ? <Spinner aria-hidden /> : null}
                {gt({ context: "verb" })`Save`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
