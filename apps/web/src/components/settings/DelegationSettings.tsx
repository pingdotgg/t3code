import {
  type DelegateRole,
  type DelegateRoleConfig,
  type ProviderInstanceId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import {
  getBuiltinDelegateRole,
  isBuiltinDelegateRole,
  isValidDelegateRoleName,
  normalizeDelegateRoleName,
} from "@t3tools/shared/delegateRoles";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, MinusIcon, PencilIcon, PlusIcon, RotateCcwIcon } from "lucide-react";
import { type FormEvent, useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { cn } from "../../lib/utils";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  BUILTIN_DELEGATE_ROLE_LABELS,
  DelegateRoleDialog,
  type DelegateRoleSaveResult,
} from "./DelegateRoleDialog";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { listScopedDelegateRoles } from "./scopedSettings";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

function ownRoleConfig(
  record: Readonly<Record<string, DelegateRoleConfig>> | undefined,
  role: string,
): DelegateRoleConfig | undefined {
  return record !== undefined && Object.hasOwn(record, role) ? record[role] : undefined;
}

function delegateRoleConfigForRename(
  role: DelegateRole,
  ownConfig: DelegateRoleConfig | undefined,
): DelegateRoleConfig {
  if (ownConfig !== undefined) return { ...ownConfig };
  return {
    ...(role.enabled === false ? { enabled: false } : {}),
    ...(role.description !== null ? { description: role.description } : {}),
    ...(role.prompt !== null ? { prompt: role.prompt } : {}),
    ...(role.modelSelection !== null ? { modelSelection: role.modelSelection } : {}),
  };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    target.closest("button, input, textarea, select, [role='switch'], [role='combobox']") !== null
  );
}

interface RoleNameEditorProps {
  readonly roleId: string;
  readonly roleLabel: string;
  readonly existingRoles: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly onSave: (nextRoleId: string) => void;
  readonly onClose: () => void;
}

function RoleNameEditor({
  roleId,
  roleLabel,
  existingRoles,
  disabled,
  onSave,
  onClose,
}: RoleNameEditorProps) {
  const gt = useGT();
  const [rawName, setRawName] = useState(roleId);
  const normalizedName = normalizeDelegateRoleName(rawName);
  const nameValid = isValidDelegateRoleName(normalizedName);
  const nameDuplicate = normalizedName !== roleId && existingRoles.has(normalizedName);
  const showNameError = rawName.trim().length > 0 && (!nameValid || nameDuplicate);
  const canSave = nameValid && !nameDuplicate && normalizedName !== roleId;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canSave) onSave(normalizedName);
  };

  return (
    <form onSubmit={submit} className="space-y-1.5 border-t border-border/50 px-3 py-2">
      <Label htmlFor={`delegate-role-rename-${roleId}`}>
        <T>Role name</T>
      </Label>
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          id={`delegate-role-rename-${roleId}`}
          autoFocus
          aria-label={gt`Rename ${{ role: roleLabel }} role`}
          value={rawName}
          disabled={disabled}
          onChange={(event) => setRawName(event.target.value)}
          placeholder={gt`e.g. security, docs, qa`}
          aria-invalid={showNameError || undefined}
          spellCheck={false}
        />
        <Button type="submit" size="xs" disabled={disabled || !canSave}>
          <T>Save</T>
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={onClose}>
          <T>Cancel</T>
        </Button>
      </div>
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
    </form>
  );
}

interface RoleDetailsEditorProps {
  readonly role: DelegateRole;
  readonly roleLabel: string;
  readonly hasCustomDescription: boolean;
  readonly disabled: boolean;
  readonly onSave: (patch: Pick<DelegateRoleConfig, "description" | "prompt">) => void;
  readonly onClose: () => void;
}

function RoleDetailsEditor({
  role,
  roleLabel,
  hasCustomDescription,
  disabled,
  onSave,
  onClose,
}: RoleDetailsEditorProps) {
  const gt = useGT();
  const savedDescription = role.description ?? "";
  const savedPrompt = role.prompt ?? "";
  const builtinDefaultDescription = getBuiltinDelegateRole(role.id)?.description ?? "";
  const [draftDescription, setDraftDescription] = useState(savedDescription);
  const [draftPrompt, setDraftPrompt] = useState(savedPrompt);
  const descriptionDirty = draftDescription !== savedDescription;
  const promptDirty = draftPrompt !== savedPrompt;
  const dirty = descriptionDirty || promptDirty;

  const saveDetails = () => {
    const patch: { description?: string | null; prompt?: string | null } = {};
    if (descriptionDirty) {
      const trimmed = draftDescription.trim();
      if (role.builtin && trimmed === builtinDefaultDescription) {
        patch.description = null;
      } else {
        patch.description = trimmed === "" ? (role.builtin ? "" : null) : trimmed;
      }
    }
    if (promptDirty) {
      const trimmed = draftPrompt.trim();
      patch.prompt = trimmed === "" ? null : draftPrompt;
    }
    onSave(patch);
    onClose();
  };

  const resetDescription = () => {
    setDraftDescription(builtinDefaultDescription);
    onSave({ description: null });
  };

  const clearPrompt = () => {
    setDraftPrompt("");
    onSave({ prompt: null });
  };

  return (
    <div className="space-y-3 border-t border-border/50 bg-background/60 px-3 py-2.5">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`delegate-role-desc-${role.id}`}>
            <T>When to use</T>
          </Label>
          {role.builtin &&
          (hasCustomDescription || draftDescription !== builtinDefaultDescription) ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={resetDescription}
            >
              <RotateCcwIcon className="size-3" />
              <T>Reset to default</T>
            </Button>
          ) : null}
        </div>
        <Input
          id={`delegate-role-desc-${role.id}`}
          aria-label={gt`${{ role: roleLabel }} description`}
          value={draftDescription}
          disabled={disabled}
          onChange={(event) => setDraftDescription(event.target.value)}
          placeholder={gt`Short description shown to the orchestrator when picking a role.`}
        />
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`delegate-role-prompt-${role.id}`}>
            <T>Prompt (optional)</T>
          </Label>
          {draftPrompt.trim() !== "" || savedPrompt.trim() !== "" ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={clearPrompt}
            >
              <T>Clear</T>
            </Button>
          ) : null}
        </div>
        <Textarea
          id={`delegate-role-prompt-${role.id}`}
          aria-label={gt`${{ role: roleLabel }} prompt`}
          value={draftPrompt}
          disabled={disabled}
          onChange={(event) => setDraftPrompt(event.target.value)}
          rows={3}
          placeholder={gt`Optional instructions prepended to tasks delegated to this role.`}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          <T>Leave prompt empty to pass the delegated task without extra role instructions.</T>
        </p>
        <Button type="button" size="xs" disabled={disabled || !dirty} onClick={saveDetails}>
          <T>Save</T>
        </Button>
      </div>
    </div>
  );
}

export function DelegationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { scope, target, targets, connectedEnvironments } = useSettingsScope();
  const settings: UnifiedSettings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [selectedRole, setSelectedRole] = useState<string | null>(null);
  const [expandedRole, setExpandedRole] = useState<string | null>(null);
  const [renamingRole, setRenamingRole] = useState<string | null>(null);

  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const presentation = resolveDefaultModelSettingsPresentation(
    {
      entries,
      providers,
      settings,
      projectId: target?.projectId ?? null,
    },
    m,
  );
  const fallbackSelection = presentation.selection;
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const unavailable = connectedEnvironments.length === 0 || !canWriteSettings;

  const mixedDelegate = useScopedSettingsMixed(["defaultDelegateModelSelection"]);
  const delegateSelection = settings.defaultDelegateModelSelection ?? fallbackSelection;
  const delegateEntry = entries.find((entry) => entry.instanceId === delegateSelection?.instanceId);
  const delegateModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    delegateSelection?.instanceId,
    delegateSelection?.model,
  );

  const scopedRoles = listScopedDelegateRoles(settings, targets);
  const existingRoleSet = new Set(scopedRoles.map(({ role }) => role.id));
  const activeSelectedRole =
    selectedRole !== null && existingRoleSet.has(selectedRole) ? selectedRole : null;
  const activeRenamingRole =
    renamingRole !== null && existingRoleSet.has(renamingRole) ? renamingRole : null;
  const canRemoveSelectedRole =
    !unavailable && activeSelectedRole !== null && !isBuiltinDelegateRole(activeSelectedRole);

  const openProviderSetup = (instanceId: ProviderInstanceId) => {
    if (representative) {
      void navigate({
        to: "/settings/providers",
        search: { environmentId: representative.environmentId, instanceId },
      });
    }
  };

  const toggleRoleSelection = (roleId: string) => {
    setSelectedRole((current) => (current === roleId ? null : roleId));
  };

  const toggleRoleEnabled = (roleId: string, enabled: boolean) => {
    updateSettings({
      delegateRoles: { [roleId]: { enabled } },
    });
  };

  const deleteCustomRole = (roleId: string) => {
    updateSettings({
      delegateRoles: { [roleId]: null },
    });
    if (selectedRole === roleId) setSelectedRole(null);
    if (expandedRole === roleId) setExpandedRole(null);
    if (renamingRole === roleId) setRenamingRole(null);
  };

  const renameCustomRole = (role: DelegateRole, newRoleId: string) => {
    if (isBuiltinDelegateRole(role.id) || newRoleId === role.id) return;
    updateSettings({
      delegateRoles: {
        [role.id]: null,
        [newRoleId]: delegateRoleConfigForRename(
          role,
          ownRoleConfig(settings.delegateRoles, role.id),
        ),
      },
    });
    setSelectedRole(newRoleId);
    setRenamingRole(null);
    if (expandedRole === role.id) setExpandedRole(newRoleId);
  };

  const handleAddRole = (result: DelegateRoleSaveResult) => {
    updateSettings({
      delegateRoles: { [result.role]: result.config },
    });
    setSelectedRole(result.role);
  };

  return (
    <>
      <SettingsSection {...searchableSetting("delegation")}>
        <SettingsRow
          serverScoped
          settingKeys={["defaultDelegateModelSelection"]}
          mixed={mixedDelegate}
          id="default-delegate-model"
          title={gt`Default model`}
          description={
            isProjectScope
              ? gt`Provider and model used for delegated tasks when a role does not set its own.`
              : gt`Provider and model used for delegated tasks when a role does not set its own. Projects can override it.`
          }
          resetAction={
            mixedDelegate || settings.defaultDelegateModelSelection !== null ? (
              <SettingResetButton
                ariaLabel={gt`Reset default delegation model to inherit from parent thread`}
                onClick={() => updateSettings({ defaultDelegateModelSelection: null })}
              />
            ) : null
          }
          control={
            delegateSelection ? (
              <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
                <ProviderModelPicker
                  environmentId={representative?.environmentId ?? null}
                  activeInstanceId={delegateSelection.instanceId}
                  model={delegateSelection.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={delegateModelOptions}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  triggerAriaLabel={gt`Default delegation model`}
                  {...(mixedDelegate
                    ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                    : settings.defaultDelegateModelSelection === null
                      ? {
                          triggerLabel: gt({
                            context: "inherit from parent thread",
                          })`Inherit from parent thread`,
                        }
                      : {})}
                  getModelDisabledReason={modelDisabledReason}
                  onOpenProviderSetup={openProviderSetup}
                  onInstanceModelChange={(instanceId, model) => {
                    const reason = modelDisabledReason(instanceId, model);
                    if (reason) {
                      toastManager.add({
                        type: "error",
                        title: gt`Default delegation model not saved`,
                        description: reason,
                      });
                      return;
                    }
                    updateSettings({
                      defaultDelegateModelSelection: pickModelSelection(
                        mixedDelegate ? null : settings.defaultDelegateModelSelection,
                        instanceId,
                        model,
                      ),
                    });
                  }}
                />
                {settings.defaultDelegateModelSelection !== null &&
                delegateEntry &&
                !mixedDelegate ? (
                  <TraitsPicker
                    provider={delegateEntry.driverKind}
                    models={delegateEntry.models}
                    model={delegateSelection.model}
                    modelOptions={delegateSelection.options ?? []}
                    allowPromptInjectedEffort={false}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    onModelOptionsChange={(options) =>
                      updateSettings({
                        defaultDelegateModelSelection: createModelSelection(
                          delegateSelection.instanceId,
                          delegateSelection.model,
                          options,
                        ),
                      })
                    }
                  />
                ) : null}
              </div>
            ) : (
              <span className="text-sm text-muted-foreground">
                <T>No providers available</T>
              </span>
            )
          }
        />

        <SettingsRow
          serverScoped
          settingKeys={["delegateRoles"]}
          id="delegation-roles"
          title={gt`Roles`}
          description={gt`Configure each role's description, provider, model, thinking level, or optional prompt.`}
        >
          <div className="overflow-hidden rounded-lg border border-border/70 bg-muted/20">
            <div className="divide-y divide-border/60">
              {scopedRoles.map(({ role, missingFromSomeTarget }) => {
                const roleLabel = isBuiltinDelegateRole(role.id)
                  ? m(BUILTIN_DELEGATE_ROLE_LABELS[role.id])
                  : role.id;
                const isDisabled = !role.enabled;
                const isSelected = activeSelectedRole === role.id;
                const isDetailsOpen = expandedRole === role.id;
                const ownConfig = ownRoleConfig(settings.delegateRoles, role.id);
                const roleSelection = role.modelSelection;
                const customPromptConfigured = role.prompt !== null;
                const hasCustomDescription = ownConfig?.description !== undefined;
                const hasCustomDetails =
                  customPromptConfigured || (role.builtin && hasCustomDescription);

                const roleEnabledMixed =
                  missingFromSomeTarget ||
                  (targets.length > 1 &&
                    targets.some(
                      (candidate) =>
                        (ownRoleConfig(candidate.settings.delegateRoles, role.id)?.enabled ??
                          true) !== role.enabled,
                    ));
                const roleModelMixed =
                  missingFromSomeTarget ||
                  (targets.length > 1 &&
                    targets.some(
                      (candidate) =>
                        JSON.stringify(
                          ownRoleConfig(candidate.settings.delegateRoles, role.id)
                            ?.modelSelection ?? null,
                        ) !== JSON.stringify(roleSelection),
                    ));
                const roleDetailsMixed =
                  missingFromSomeTarget ||
                  (targets.length > 1 &&
                    targets.some((candidate) => {
                      const candidateConfig = ownRoleConfig(
                        candidate.settings.delegateRoles,
                        role.id,
                      );
                      return (
                        (candidateConfig?.prompt ?? null) !== (ownConfig?.prompt ?? null) ||
                        (candidateConfig?.description ?? null) !== (ownConfig?.description ?? null)
                      );
                    }));

                const effectiveRoleSelection = roleSelection ?? delegateSelection;
                const roleEntry = entries.find(
                  (entry) => entry.instanceId === effectiveRoleSelection?.instanceId,
                );
                const roleModelOptions = getCustomModelOptionsByInstance(
                  settings,
                  providers,
                  effectiveRoleSelection?.instanceId,
                  effectiveRoleSelection?.model,
                );

                return (
                  <div
                    key={role.id}
                    id={`delegate-role-${role.id}`}
                    data-selected={isSelected ? "true" : undefined}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    aria-labelledby={`delegate-role-label-${role.id}`}
                    onClick={(event) => {
                      if (isInteractiveTarget(event.target)) return;
                      toggleRoleSelection(role.id);
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      toggleRoleSelection(role.id);
                    }}
                    className={cn(
                      "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring transition-colors first:rounded-t-lg",
                      isSelected
                        ? "bg-primary/15 ring-1 ring-inset ring-primary/45"
                        : "hover:bg-accent/40",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2">
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Switch
                          aria-label={gt`Enable ${{ role: roleLabel }} role`}
                          mixed={roleEnabledMixed}
                          checked={roleEnabledMixed ? false : role.enabled}
                          onCheckedChange={(enabled) => toggleRoleEnabled(role.id, enabled)}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              id={`delegate-role-label-${role.id}`}
                              className={cn(
                                "truncate text-sm font-medium text-foreground",
                                isDisabled && "text-muted-foreground",
                              )}
                            >
                              {roleLabel}
                            </span>
                            {!role.builtin ? (
                              <>
                                <Badge variant="secondary" size="sm">
                                  <T>Custom</T>
                                </Badge>
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={unavailable}
                                  aria-label={gt`Rename ${{ role: roleLabel }} role`}
                                  title={gt`Rename ${{ role: roleLabel }} role`}
                                  onClick={() => {
                                    setSelectedRole(role.id);
                                    setExpandedRole(null);
                                    setRenamingRole(role.id);
                                  }}
                                >
                                  <PencilIcon className="size-3" aria-hidden="true" />
                                </Button>
                              </>
                            ) : null}
                            <Button
                              type="button"
                              size="xs"
                              variant={hasCustomDetails ? "secondary" : "ghost"}
                              disabled={unavailable}
                              aria-expanded={isDetailsOpen}
                              aria-label={gt`Edit ${{ role: roleLabel }} instructions`}
                              onClick={() =>
                                setExpandedRole((current) => (current === role.id ? null : role.id))
                              }
                            >
                              <T>Prompt</T>
                              {hasCustomDetails ? (
                                <span className="size-1.5 rounded-full bg-primary" aria-hidden />
                              ) : null}
                              <ChevronDownIcon
                                className={cn(
                                  "size-3 opacity-70 transition-transform",
                                  isDetailsOpen && "rotate-180",
                                )}
                              />
                            </Button>
                            {roleDetailsMixed ? (
                              <Badge variant="outline" size="sm">
                                <T context="values differ across targets">Mixed</T>
                              </Badge>
                            ) : null}
                          </div>
                          {role.description !== null ? (
                            <p className="truncate text-xs text-muted-foreground">
                              {role.description}
                            </p>
                          ) : null}
                          {activeRenamingRole === role.id ? (
                            <RoleNameEditor
                              key={`rename-${role.id}`}
                              roleId={role.id}
                              roleLabel={roleLabel}
                              existingRoles={existingRoleSet}
                              disabled={unavailable}
                              onSave={(newRoleId) => renameCustomRole(role, newRoleId)}
                              onClose={() => setRenamingRole(null)}
                            />
                          ) : null}
                        </div>
                      </div>

                      <div
                        className={cn(
                          "flex min-w-0 flex-wrap items-center justify-end gap-1.5",
                          isDisabled && "opacity-60",
                        )}
                      >
                        {effectiveRoleSelection ? (
                          <>
                            {roleModelMixed || roleSelection !== null ? (
                              <SettingResetButton
                                ariaLabel={gt`Reset ${{ role: roleLabel }} model to inherit from default`}
                                onClick={() =>
                                  updateSettings({
                                    delegateRoles: { [role.id]: { modelSelection: null } },
                                  })
                                }
                              />
                            ) : null}
                            <ProviderModelPicker
                              environmentId={representative?.environmentId ?? null}
                              activeInstanceId={effectiveRoleSelection.instanceId}
                              model={effectiveRoleSelection.model}
                              lockedProvider={null}
                              instanceEntries={entries}
                              modelOptionsByInstance={roleModelOptions}
                              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                              triggerAriaLabel={gt`${{ role: roleLabel }} model`}
                              {...(roleModelMixed
                                ? {
                                    triggerLabel: gt({
                                      context: "values differ across targets",
                                    })`Mixed`,
                                  }
                                : roleSelection === null
                                  ? {
                                      triggerLabel: gt({
                                        context: "use the default delegation model",
                                      })`Inherit from default`,
                                    }
                                  : {})}
                              getModelDisabledReason={modelDisabledReason}
                              onOpenProviderSetup={openProviderSetup}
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
                                updateSettings({
                                  delegateRoles: {
                                    [role.id]: {
                                      modelSelection: pickModelSelection(
                                        roleModelMixed ? null : roleSelection,
                                        instanceId,
                                        model,
                                      ),
                                    },
                                  },
                                });
                              }}
                            />
                            {roleSelection !== null && roleEntry && !roleModelMixed ? (
                              <TraitsPicker
                                provider={roleEntry.driverKind}
                                models={roleEntry.models}
                                model={roleSelection.model}
                                modelOptions={roleSelection.options ?? []}
                                allowPromptInjectedEffort={false}
                                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                                onModelOptionsChange={(options) =>
                                  updateSettings({
                                    delegateRoles: {
                                      [role.id]: {
                                        modelSelection: createModelSelection(
                                          roleSelection.instanceId,
                                          roleSelection.model,
                                          options,
                                        ),
                                      },
                                    },
                                  })
                                }
                              />
                            ) : null}
                          </>
                        ) : (
                          <span className="text-sm text-muted-foreground">
                            <T>No providers available</T>
                          </span>
                        )}
                      </div>
                    </div>

                    {isDetailsOpen ? (
                      <RoleDetailsEditor
                        // Field-specific saves must not remount and discard the other draft.
                        key={role.id}
                        role={role}
                        roleLabel={roleLabel}
                        hasCustomDescription={hasCustomDescription}
                        disabled={unavailable}
                        onSave={(patch) =>
                          updateSettings({
                            delegateRoles: { [role.id]: patch },
                          })
                        }
                        onClose={() => setExpandedRole(null)}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="flex items-center border-t border-border/60 bg-muted/35 px-2 py-1.5">
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={unavailable}
                  aria-label={gt`Add role`}
                  title={gt`Add role`}
                  onClick={() => setAddDialogOpen(true)}
                >
                  <PlusIcon className="size-3.5" />
                </Button>
                <Tooltip>
                  <TooltipTrigger delay={200} render={<span className="inline-flex" />}>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={!canRemoveSelectedRole}
                      aria-label={gt`Remove selected role`}
                      onClick={() => {
                        if (activeSelectedRole && !isBuiltinDelegateRole(activeSelectedRole)) {
                          deleteCustomRole(activeSelectedRole);
                        }
                      }}
                    >
                      <MinusIcon className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    {canRemoveSelectedRole
                      ? gt`Remove ${{ role: activeSelectedRole }} role`
                      : activeSelectedRole !== null && isBuiltinDelegateRole(activeSelectedRole)
                        ? gt`Built-in roles cannot be removed; toggle off to disable.`
                        : gt`Select a custom role to remove`}
                  </TooltipPopup>
                </Tooltip>
              </div>
            </div>
          </div>
        </SettingsRow>
      </SettingsSection>

      <DelegateRoleDialog
        open={addDialogOpen}
        onOpenChange={setAddDialogOpen}
        existingRoles={existingRoleSet}
        fallbackSelection={fallbackSelection}
        entries={entries}
        providers={providers}
        settings={settings}
        environmentId={representative?.environmentId ?? null}
        modelDisabledReason={modelDisabledReason}
        onOpenProviderSetup={openProviderSetup}
        onSave={handleAddRole}
      />
    </>
  );
}
