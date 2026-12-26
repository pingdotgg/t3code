import { useAtomValue } from "@effect/atom-react";
import {
  providerFallbackDeviceKeyAtom,
  updateProviderFallbackPolicy,
} from "@t3tools/client-runtime/providerFallback";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  type ProviderFallbackPolicy,
} from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useManagedPolicy } from "../../state/managedPolicy";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import {
  appendFallbackOrderItem,
  clampFallbackPercent,
  type FallbackEditScope,
  isDuplicateFallbackModel,
  MAX_FALLBACK_PERCENT,
  MAX_PROVIDER_FALLBACK_ORDER,
  MIN_FALLBACK_PERCENT,
  moveFallbackOrderItem,
  pickSeedFallbackSelection,
  removeFallbackOrderItem,
  replaceFallbackOrderItem,
  resolveEffectiveFallbackPolicy,
  resolveScopedFallbackPolicy,
  summarizeFallbackPolicy,
} from "./providerFallbackSettings.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";

const NULL_DEVICE_KEY_ATOM = Atom.make<string | null>(null);

function PercentNumberField(props: {
  readonly value: number;
  readonly disabled: boolean;
  readonly decreaseLabel: string;
  readonly inputLabel: string;
  readonly increaseLabel: string;
  readonly onCommit: (next: number) => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <div className="w-24">
        <NumberField
          size="sm"
          min={MIN_FALLBACK_PERCENT}
          max={MAX_FALLBACK_PERCENT}
          step={1}
          disabled={props.disabled}
          value={props.value}
          onValueCommitted={(value) => {
            if (value === null) return;
            props.onCommit(clampFallbackPercent(value));
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={props.decreaseLabel} />
            <NumberFieldInput aria-label={props.inputLabel} onKeyDown={commitNumberFieldOnEnter} />
            <NumberFieldIncrement aria-label={props.increaseLabel} />
          </NumberFieldGroup>
        </NumberField>
      </div>
      <span aria-hidden className="text-xs text-muted-foreground tabular-nums">
        %
      </span>
    </div>
  );
}

/** Ordered provider fallback editor for one environment, with an optional override for this device. */
export function ProviderFallbackSettings({
  environmentId,
  providers,
  readOnly,
  onOpenProviderSetup,
}: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly readOnly: boolean;
  readonly onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const deviceKey = useAtomValue(providerFallbackDeviceKeyAtom(environmentId));
  const managedPolicy = useManagedPolicy(environmentId);
  const [scope, setScope] = useState<FallbackEditScope>("shared");

  const {
    policy: savedPolicy,
    hasOverride,
    editingDevice,
  } = resolveScopedFallbackPolicy(settings, deviceKey, scope);
  const targetDeviceKey = editingDevice ? deviceKey : null;
  const managedPath = editingDevice ? "providerFallbackByDevice" : "providerFallback";
  const managedOrganization =
    managedPolicy !== undefined && isManagedSettingPath(managedPolicy, managedPath)
      ? managedPolicy.organization
      : undefined;
  const locked = readOnly || managedOrganization !== undefined;

  // Keep a local draft across rapid edits (reorders, toggles) until the server echoes back.
  const [draft, setDraft] = useState<{
    readonly scopeKey: FallbackEditScope;
    readonly base: ProviderFallbackPolicy;
    readonly value: ProviderFallbackPolicy;
  } | null>(null);
  const currentScopeKey: FallbackEditScope = editingDevice ? "device" : "shared";
  const activeDraft =
    draft !== null && draft.scopeKey === currentScopeKey && Equal.equals(draft.base, savedPolicy)
      ? draft.value
      : null;
  const policy = activeDraft ?? savedPolicy;

  const commitPolicy = (nextPolicy: ProviderFallbackPolicy | null) => {
    if (locked) return;
    if (nextPolicy === null) {
      if (targetDeviceKey === null) return;
      setDraft(null);
      updateSettings(updateProviderFallbackPolicy(settings, targetDeviceKey, null));
      return;
    }
    setDraft({ scopeKey: currentScopeKey, base: savedPolicy, value: nextPolicy });
    updateSettings(updateProviderFallbackPolicy(settings, targetDeviceKey, nextPolicy), {
      onFailed: () => setDraft(null),
    });
  };

  const entries = providerInstanceEntriesFor(providers, settings, null);
  const baseModelOptions = getCustomModelOptionsByInstance(settings, providers);
  const seedSelection = pickSeedFallbackSelection(entries, baseModelOptions, policy.order);
  const showDeviceOverridePrompt = editingDevice && !hasOverride && activeDraft === null;
  const isAtOrderLimit = policy.order.length >= MAX_PROVIDER_FALLBACK_ORDER;
  const canAddModel = !locked && !isAtOrderLimit && seedSelection !== null;

  const handleOrderChange = (nextOrder: ReadonlyArray<ModelSelection>) => {
    if (Equal.equals(nextOrder, policy.order)) return;
    commitPolicy({ ...policy, order: nextOrder });
  };

  const { id, title } = searchableSetting("provider-fallback");

  return (
    <SettingsSection
      id={id}
      title={title}
      description={gt`Stay on the current provider while healthy. Switch to the highest-ranked eligible model when remaining usage drops below your threshold or hits a confirmed limit.`}
      headerAction={
        deviceKey !== null ? (
          <ToggleGroup
            aria-label={gt`Fallback scope`}
            value={[currentScopeKey]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "shared" || next === "device") {
                setScope(next);
                setDraft(null);
              }
            }}
          >
            <Toggle value="shared">{gt`Service default`}</Toggle>
            <Toggle value="device">
              <T>This device</T>
              {hasOverride ? (
                <Badge variant="secondary" size="sm">
                  {settings.providerFallbackByDevice[deviceKey]?.enabled === false ? (
                    <T context="provider fallback is turned off">Off</T>
                  ) : (
                    <T>Custom</T>
                  )}
                </Badge>
              ) : null}
            </Toggle>
          </ToggleGroup>
        ) : null
      }
    >
      {showDeviceOverridePrompt ? (
        <SettingsRow
          title={gt`Following service default`}
          description={gt`This device uses the service-wide fallback policy. Create a device override to customize it or explicitly disable fallback here.`}
          status={
            managedOrganization
              ? gt`Managed by ${{ organization: managedOrganization }}.`
              : undefined
          }
          control={
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={locked}
                onClick={() =>
                  commitPolicy({
                    ...settings.providerFallback,
                    enabled: false,
                  })
                }
              >
                <T>Disable on this device</T>
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={locked}
                onClick={() => commitPolicy({ ...settings.providerFallback })}
              >
                <T>Customize for this device</T>
              </Button>
            </div>
          }
        />
      ) : (
        <>
          {editingDevice ? (
            <SettingsRow
              title={gt`This device override`}
              description={gt`Applies only to this device. Revert to follow the service default again.`}
              status={
                managedOrganization
                  ? gt`Managed by ${{ organization: managedOrganization }}.`
                  : undefined
              }
              control={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={locked}
                  onClick={() => commitPolicy(null)}
                >
                  <T>Revert to service default</T>
                </Button>
              }
            />
          ) : null}

          <SettingsRow
            title={
              editingDevice ? gt`Enable fallback on this device` : gt`Enable provider fallback`
            }
            description={
              editingDevice
                ? gt`Turn off to explicitly disable automatic fallback on this device while keeping the service default unchanged.`
                : gt`Automatically switch subagents to the highest-ranked eligible model when the current provider runs low or hits a limit.`
            }
            status={
              !editingDevice && managedOrganization
                ? gt`Managed by ${{ organization: managedOrganization }}.`
                : undefined
            }
            resetAction={
              !locked &&
              !editingDevice &&
              !Equal.equals(policy, DEFAULT_PROVIDER_FALLBACK_POLICY) ? (
                <SettingResetButton
                  ariaLabel={gt`Reset provider fallback to default`}
                  onClick={() => commitPolicy(DEFAULT_PROVIDER_FALLBACK_POLICY)}
                />
              ) : null
            }
            control={
              <Switch
                aria-label={
                  editingDevice ? gt`Enable fallback on this device` : gt`Enable provider fallback`
                }
                checked={policy.enabled}
                disabled={locked}
                onCheckedChange={(checked) =>
                  commitPolicy({ ...policy, enabled: Boolean(checked) })
                }
              />
            }
          />

          <SettingsRow
            title={gt`Fallback order`}
            description={gt`Checked from top to bottom when switching. Include the provider instance, exact model, and any model options.`}
          >
            <div className="flex flex-col gap-1.5 pt-3 pb-2">
              {policy.order.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No models in the fallback order yet. Add models in priority order.</T>
                </p>
              ) : (
                <ol aria-label={gt`Fallback order`} className="flex flex-col gap-1.5">
                  {policy.order.map((selection, index) => {
                    const rowEntry = entries.find(
                      (entry) => entry.instanceId === selection.instanceId,
                    );
                    const rowModelOptions = getCustomModelOptionsByInstance(
                      settings,
                      providers,
                      selection.instanceId,
                      selection.model,
                    );
                    return (
                      <li
                        key={`${selection.instanceId}:${selection.model}`}
                        className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/60 bg-background/60 px-2 py-1.5"
                      >
                        <span
                          aria-hidden
                          className="w-5 shrink-0 text-center text-xs font-medium text-muted-foreground tabular-nums"
                        >
                          {index + 1}
                        </span>
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                          <ProviderModelPicker
                            environmentId={environmentId}
                            activeInstanceId={selection.instanceId}
                            model={selection.model}
                            lockedProvider={null}
                            instanceEntries={entries}
                            modelOptionsByInstance={rowModelOptions}
                            size="xs"
                            disabled={locked}
                            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                            triggerAriaLabel={gt`Fallback model #${{ rank: index + 1 }}`}
                            getModelDisabledReason={(instanceId, model) =>
                              isDuplicateFallbackModel(policy.order, { instanceId, model }, index)
                                ? gt`Already in fallback order`
                                : null
                            }
                            {...(onOpenProviderSetup ? { onOpenProviderSetup } : {})}
                            onInstanceModelChange={(instanceId, model) => {
                              const updated = pickModelSelection(selection, instanceId, model);
                              handleOrderChange(
                                replaceFallbackOrderItem(policy.order, index, updated),
                              );
                            }}
                          />
                          {rowEntry ? (
                            <TraitsPicker
                              provider={rowEntry.driverKind}
                              instanceId={selection.instanceId}
                              models={rowEntry.models}
                              model={selection.model}
                              modelOptions={selection.options ?? []}
                              size="xs"
                              disabled={locked}
                              allowPromptInjectedEffort={false}
                              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                              onModelOptionsChange={(options) =>
                                handleOrderChange(
                                  replaceFallbackOrderItem(
                                    policy.order,
                                    index,
                                    createModelSelection(
                                      selection.instanceId,
                                      selection.model,
                                      options,
                                    ),
                                  ),
                                )
                              }
                            />
                          ) : null}
                        </div>
                        <div className="ml-auto flex shrink-0 items-center gap-0.5">
                          <SharedTooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                disabled={locked || index === 0}
                                aria-label={gt`Move fallback model #${{ rank: index + 1 }} up`}
                                onClick={() =>
                                  handleOrderChange(moveFallbackOrderItem(policy.order, index, -1))
                                }
                              >
                                <ChevronUpIcon aria-hidden />
                              </Button>
                            }
                            label={gt`Move up`}
                          />
                          <SharedTooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                disabled={locked || index === policy.order.length - 1}
                                aria-label={gt`Move fallback model #${{ rank: index + 1 }} down`}
                                onClick={() =>
                                  handleOrderChange(moveFallbackOrderItem(policy.order, index, 1))
                                }
                              >
                                <ChevronDownIcon aria-hidden />
                              </Button>
                            }
                            label={gt`Move down`}
                          />
                          <SharedTooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-destructive"
                                disabled={locked}
                                aria-label={gt`Remove fallback model #${{ rank: index + 1 }}`}
                                onClick={() =>
                                  handleOrderChange(removeFallbackOrderItem(policy.order, index))
                                }
                              >
                                <XIcon aria-hidden />
                              </Button>
                            }
                            label={gt`Remove`}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {seedSelection ? (
                  <ProviderModelPicker
                    environmentId={environmentId}
                    activeInstanceId={seedSelection.instanceId}
                    model={seedSelection.model}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={baseModelOptions}
                    size="xs"
                    disabled={!canAddModel}
                    triggerLabel={gt`Add model`}
                    triggerAriaLabel={gt`Add model to fallback order`}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    getModelDisabledReason={(instanceId, model) =>
                      isDuplicateFallbackModel(policy.order, { instanceId, model }, null)
                        ? gt`Already in fallback order`
                        : null
                    }
                    {...(onOpenProviderSetup ? { onOpenProviderSetup } : {})}
                    onInstanceModelChange={(instanceId, model) =>
                      handleOrderChange(
                        appendFallbackOrderItem(
                          policy.order,
                          createModelSelection(instanceId, model),
                        ),
                      )
                    }
                  />
                ) : (
                  <Button size="xs" variant="outline" disabled>
                    <PlusIcon aria-hidden />
                    <T>Add model</T>
                  </Button>
                )}
                {isAtOrderLimit ? (
                  <span className="text-xs text-muted-foreground">
                    <T>
                      Maximum of <Var>{MAX_PROVIDER_FALLBACK_ORDER}</Var> models reached.
                    </T>
                  </span>
                ) : policy.order.length > 0 ? (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {gt`${plural(
                      { count: policy.order.length },
                      {
                        one: part`${{ count: policy.order.length }} ranked model`,
                        other: part`${{ count: policy.order.length }} ranked models`,
                      },
                    )}`}
                  </span>
                ) : null}
              </div>
            </div>
          </SettingsRow>

          <SettingsRow
            title={gt`Switch below`}
            description={gt`Switch away when the current provider's remaining usage drops below this percentage. Confirmed provider limits also trigger switching.`}
            control={
              <PercentNumberField
                value={policy.switchBelowPercent}
                disabled={locked}
                decreaseLabel={gt`Decrease switch below percentage`}
                inputLabel={gt`Switch below percentage`}
                increaseLabel={gt`Increase switch below percentage`}
                onCommit={(switchBelowPercent) => {
                  if (switchBelowPercent !== policy.switchBelowPercent) {
                    commitPolicy({ ...policy, switchBelowPercent });
                  }
                }}
              />
            }
          />

          <SettingsRow
            title={gt`Minimum destination`}
            description={gt`Only switch to a ranked model whose provider has at least this much remaining usage.`}
            control={
              <PercentNumberField
                value={policy.minimumTargetPercent}
                disabled={locked}
                decreaseLabel={gt`Decrease minimum destination percentage`}
                inputLabel={gt`Minimum destination percentage`}
                increaseLabel={gt`Increase minimum destination percentage`}
                onCommit={(minimumTargetPercent) => {
                  if (minimumTargetPercent !== policy.minimumTargetPercent) {
                    commitPolicy({ ...policy, minimumTargetPercent });
                  }
                }}
              />
            }
          />

          <SettingsRow
            title={gt`Use reset credit before switching`}
            description={gt`Automatically redeem one available reset credit on the current provider before falling back to another model.`}
            control={
              <Switch
                aria-label={gt`Use reset credit before switching`}
                checked={policy.autoRedeem}
                disabled={locked}
                onCheckedChange={(checked) =>
                  commitPolicy({ ...policy, autoRedeem: Boolean(checked) })
                }
              />
            }
          />

          <SettingsRow
            title={gt`Include main threads`}
            description={gt`Also apply automatic provider fallback to main threads, in addition to subagents.`}
            control={
              <Switch
                aria-label={gt`Include main threads`}
                checked={policy.includeMainThreads}
                disabled={locked}
                onCheckedChange={(checked) =>
                  commitPolicy({ ...policy, includeMainThreads: Boolean(checked) })
                }
              />
            }
          />
        </>
      )}
    </SettingsSection>
  );
}

/** Compact pointer inside Threads → Usage limits that summarizes and opens Provider fallback. */
export function ProviderFallbackSummaryRow() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environment, connectedEnvironments, scope } = useSettingsScope();
  const deviceKey = useAtomValue(
    environment ? providerFallbackDeviceKeyAtom(environment.environmentId) : NULL_DEVICE_KEY_ATOM,
  );
  if (scope.kind === "project" || scope.kind === "checkout" || !environment?.serverConfig) {
    return null;
  }
  const effective = resolveEffectiveFallbackPolicy(environment.serverConfig.settings, deviceKey);
  const summary =
    connectedEnvironments.length > 1
      ? gt`Configured per environment in Providers.`
      : summarizeFallbackPolicy(effective.policy, effective.overridden, m);

  return (
    <SettingsRow
      title={gt`Provider fallback`}
      description={gt`Switch to ranked fallback models when remaining usage drops below your threshold or hits a limit.`}
      status={summary}
      control={
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/settings/providers",
              search:
                scope.kind === "environment"
                  ? { machine: scope.environmentId }
                  : { machine: environment.environmentId },
              hash: "provider-fallback",
            })
          }
        >
          <T>Configure</T>
        </Button>
      }
    />
  );
}
