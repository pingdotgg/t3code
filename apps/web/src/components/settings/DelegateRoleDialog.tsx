import {
  type DelegateRoleConfig,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { isValidDelegateRoleName, normalizeDelegateRoleName } from "@t3tools/shared/delegateRoles";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { msg, T, useGT } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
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
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";

export const BUILTIN_DELEGATE_ROLE_LABELS = {
  explorer: msg("Explorer"),
  implementer: msg("Implementer"),
  verifier: msg("Verifier"),
  reviewer: msg("Reviewer"),
  advisor: msg("Advisor"),
} as const;

export interface DelegateRoleSaveResult {
  readonly role: string;
  readonly config: DelegateRoleConfig;
  readonly excludeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly onSavedEnvironments?: (environmentIds: ReadonlyArray<EnvironmentId>) => void;
}

export interface DelegateRoleDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly existingRoles: ReadonlySet<string>;
  readonly fallbackSelection: ModelSelection | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly environmentId: EnvironmentId | null;
  readonly modelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  readonly onOpenProviderSetup: (instanceId: ProviderInstanceId) => void;
  readonly onSave: (result: DelegateRoleSaveResult) => Promise<boolean> | boolean | void;
}

type DelegateRoleFormProps = Omit<DelegateRoleDialogProps, "open"> & {
  readonly onSavingChange: (saving: boolean) => void;
};

function DelegateRoleForm({
  onOpenChange,
  onSavingChange,
  existingRoles,
  fallbackSelection,
  entries,
  providers,
  settings,
  environmentId,
  modelDisabledReason,
  onOpenProviderSetup,
  onSave,
}: DelegateRoleFormProps) {
  const gt = useGT();
  const [initialExistingRoles] = useState(() => new Set(existingRoles));
  const [rawName, setRawName] = useState("");
  const [descriptionText, setDescriptionText] = useState("");
  const [draftSelection, setDraftSelection] = useState<ModelSelection | null>(null);
  const [promptText, setPromptText] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [retryingRole, setRetryingRole] = useState<string | null>(null);
  const [acceptedEnvironmentIds, setAcceptedEnvironmentIds] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );

  const normalizedName = normalizeDelegateRoleName(rawName);
  const nameValid = isValidDelegateRoleName(normalizedName);
  const isRetryingFailedRole =
    retryingRole !== null &&
    normalizedName === retryingRole &&
    !initialExistingRoles.has(normalizedName);
  const nameDuplicate =
    normalizedName !== "" && existingRoles.has(normalizedName) && !isRetryingFailedRole;
  const showNameError = rawName.trim().length > 0 && (!nameValid || nameDuplicate);

  const effectivePickerSelection =
    draftSelection ?? settings.defaultDelegateModelSelection ?? fallbackSelection;
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    effectivePickerSelection?.instanceId,
    effectivePickerSelection?.model,
  );
  const activeEntry = entries.find(
    (entry) => entry.instanceId === effectivePickerSelection?.instanceId,
  );

  const canSave = nameValid && !nameDuplicate && !saving;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    const trimmedDescription = descriptionText.trim();
    const config: DelegateRoleConfig = {
      ...(trimmedDescription !== "" ? { description: trimmedDescription } : {}),
      ...(draftSelection !== null ? { modelSelection: draftSelection } : {}),
      ...(promptText.trim() !== "" ? { prompt: promptText } : {}),
    };
    setSaving(true);
    onSavingChange(true);
    setSaveFailed(false);
    const excludedForAttempt = isRetryingFailedRole
      ? acceptedEnvironmentIds
      : new Set<EnvironmentId>();
    const saved = await onSave({
      role: normalizedName,
      config,
      ...(excludedForAttempt.size > 0 ? { excludeEnvironmentIds: excludedForAttempt } : {}),
      onSavedEnvironments: (ids) => {
        setAcceptedEnvironmentIds((current) => {
          const next = new Set(isRetryingFailedRole ? current : []);
          for (const id of ids) next.add(id);
          return next;
        });
      },
    });
    setSaving(false);
    onSavingChange(false);
    if (saved !== false) {
      onOpenChange(false);
    } else {
      setRetryingRole(normalizedName);
      setSaveFailed(true);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
      <DialogHeader>
        <DialogTitle>
          <T>Add delegation role</T>
        </DialogTitle>
        <DialogDescription>
          {gt`Configure the description, provider, model, and optional instructions for tasks delegated to this role.`}
        </DialogDescription>
      </DialogHeader>

      <DialogPanel>
        <div className="space-y-5">
          <div className="space-y-1.5">
            <Label htmlFor="delegate-role-name">
              <T>Role name</T>
            </Label>
            <Input
              id="delegate-role-name"
              autoFocus
              value={rawName}
              onChange={(event) => setRawName(event.target.value)}
              placeholder={gt`e.g. security, docs, qa`}
              aria-invalid={showNameError || undefined}
              spellCheck={false}
            />
            {showNameError ? (
              <p className="text-xs text-destructive-foreground">
                {nameDuplicate
                  ? gt`A role named "${{ name: normalizedName }}" already exists.`
                  : gt`Use lowercase letters, numbers, hyphens, or underscores, starting with a letter or number.`}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {normalizedName && normalizedName !== rawName.trim()
                  ? gt`Will be saved as "${{ name: normalizedName }}".`
                  : gt`Identifier passed to delegate_task({ role }). Lowercase letters, numbers, hyphens, or underscores.`}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="delegate-role-description">
              <T>When to use (optional)</T>
            </Label>
            <Input
              id="delegate-role-description"
              value={descriptionText}
              onChange={(event) => setDescriptionText(event.target.value)}
              placeholder={gt`e.g. audit auth boundaries, input validation, and secrets`}
            />
            <p className="text-xs text-muted-foreground">
              <T>Short description shown to the orchestrator when picking a role.</T>
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label>
                <T>Provider &amp; model</T>
              </Label>
              {draftSelection !== null ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setDraftSelection(null)}
                >
                  <RotateCcwIcon className="size-3" />
                  <T>Inherit from default</T>
                </Button>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Provider and model used for this role. Leave as inherit to use the default
                delegation model.
              </T>
            </p>
            {effectivePickerSelection ? (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={effectivePickerSelection.instanceId}
                  model={effectivePickerSelection.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={modelOptions}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  triggerAriaLabel={gt`Role provider and model`}
                  {...(draftSelection === null
                    ? {
                        triggerLabel: gt({
                          context: "use the default delegation model",
                        })`Inherit from default`,
                      }
                    : {})}
                  getModelDisabledReason={modelDisabledReason}
                  onOpenProviderSetup={onOpenProviderSetup}
                  onInstanceModelChange={(instanceId, model) => {
                    const reason = modelDisabledReason(instanceId, model);
                    if (reason) {
                      toastManager.add({
                        type: "error",
                        title: gt`Model not selected`,
                        description: reason,
                      });
                      return;
                    }
                    setDraftSelection(pickModelSelection(draftSelection, instanceId, model));
                  }}
                />
                {draftSelection !== null && activeEntry ? (
                  <TraitsPicker
                    provider={activeEntry.driverKind}
                    models={activeEntry.models}
                    model={draftSelection.model}
                    modelOptions={draftSelection.options ?? []}
                    allowPromptInjectedEffort={false}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    onModelOptionsChange={(options) =>
                      setDraftSelection(
                        createModelSelection(
                          draftSelection.instanceId,
                          draftSelection.model,
                          options,
                        ),
                      )
                    }
                  />
                ) : null}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>No providers available</T>
              </p>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="delegate-role-prompt">
                <T>Prompt (optional)</T>
              </Label>
              {promptText.trim() !== "" ? (
                <Button type="button" size="xs" variant="ghost" onClick={() => setPromptText("")}>
                  <RotateCcwIcon className="size-3" />
                  <T>Clear prompt</T>
                </Button>
              ) : null}
            </div>
            <Textarea
              id="delegate-role-prompt"
              value={promptText}
              onChange={(event) => setPromptText(event.target.value)}
              rows={4}
              placeholder={gt`Optional instructions prepended to tasks delegated to this role.`}
            />
            <p className="text-xs text-muted-foreground">
              <T>Leave empty to pass the delegated task without extra role instructions.</T>
            </p>
          </div>
          {saveFailed ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              <T>Could not save role. Try again.</T>
            </p>
          ) : null}
        </div>
      </DialogPanel>

      <DialogFooter>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={saving}
          onClick={() => onOpenChange(false)}
        >
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="sm" disabled={!canSave}>
          <T>Add role</T>
        </Button>
      </DialogFooter>
    </form>
  );
}

export function DelegateRoleDialog(props: DelegateRoleDialogProps) {
  const [saving, setSaving] = useState(false);
  const handleOpenChange = (open: boolean) => {
    if (!open && saving) return;
    props.onOpenChange(open);
  };
  return (
    <Dialog open={props.open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-lg" showCloseButton={!saving}>
        {props.open ? (
          <DelegateRoleForm {...props} onOpenChange={handleOpenChange} onSavingChange={setSaving} />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
