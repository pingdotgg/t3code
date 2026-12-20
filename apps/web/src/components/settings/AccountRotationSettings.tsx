import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  resolveAccountIdentities,
  summarizeProviderRemainingPercent,
} from "@t3tools/shared/accountRotation";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { mergeEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentScope } from "../../state/session";
import { useManagedPolicy } from "~/state/managedPolicy";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export interface RotationAccountRow {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
}

function multiAccountRotationInstanceIds(
  providers: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly enabled: boolean;
  }>,
): ReadonlyArray<ProviderInstanceId> {
  const counts = new Map<ProviderDriverKind, number>();
  for (const provider of providers) {
    if (!provider.enabled) continue;
    counts.set(provider.driver, (counts.get(provider.driver) ?? 0) + 1);
  }
  return providers
    .filter((provider) => provider.enabled && (counts.get(provider.driver) ?? 0) >= 2)
    .map((provider) => provider.instanceId);
}

export function AccountRotationSettings({
  environmentId,
  settings,
  serverProviders,
  instances,
  readOnly,
  updateSettings,
}: {
  environmentId: EnvironmentId;
  settings: ServerSettings;
  serverProviders: ReadonlyArray<ServerProvider>;
  instances: ReadonlyArray<RotationAccountRow>;
  readOnly: boolean;
  updateSettings: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const managedPolicy = useManagedPolicy(environmentId);
  const [now] = useState(() => Date.now());
  const disabled =
    readOnly || !canWriteSettings || isManagedSettingPath(managedPolicy, "accountRotation");

  const rotation = settings.accountRotation;
  const marked = rotation.instanceIds;
  const markedSet = new Set(marked);
  const accounts = instances.filter(
    (instance) => instance.enabled || (rotation.enabled && markedSet.has(instance.instanceId)),
  );
  // Stays while rotation is on, so marks or fallback entries left from before can still be removed.
  if (accounts.length === 0 && !rotation.enabled && rotation.fallbackChain.length === 0) {
    return null;
  }

  const enabledAccounts = accounts.filter((account) => account.enabled);
  const identities = resolveAccountIdentities(
    enabledAccounts.map((account) => ({
      ...account,
      credentialFingerprint: serverProviders.find(
        (provider) => provider.instanceId === account.instanceId,
      )?.usageLimits?.credentialFingerprint,
    })),
  );
  const identityCounts = new Map<string, number>();
  for (const account of enabledAccounts) {
    const identity = identities.get(account.instanceId);
    if (identity) identityCounts.set(identity, (identityCounts.get(identity) ?? 0) + 1);
  }

  const groupedAccounts = new Map<ProviderDriverKind, RotationAccountRow[]>();
  for (const account of accounts) {
    const list = groupedAccounts.get(account.driver);
    if (list) list.push(account);
    else groupedAccounts.set(account.driver, [account]);
  }
  const entries = providerInstanceEntriesFor(serverProviders, settings, null);
  const unifiedSettings = mergeEnvironmentSettings(settings, DEFAULT_CLIENT_SETTINGS);
  const seenFallbackKeys = new Map<string, number>();
  const fallbackRows = rotation.fallbackChain.map((entry, index) => {
    const baseKey = `${entry.instanceId}:${entry.model}`;
    const occurrence = (seenFallbackKeys.get(baseKey) ?? 0) + 1;
    seenFallbackKeys.set(baseKey, occurrence);
    return { entry, index, key: `${baseKey}#${occurrence}` };
  });

  const patchRotation = (patch: NonNullable<ServerSettingsPatch["accountRotation"]>) => {
    updateSettings({ accountRotation: patch });
  };

  const setEnabled = (enabled: boolean) => {
    if (enabled && marked.length === 0) {
      patchRotation({
        enabled: true,
        instanceIds: multiAccountRotationInstanceIds(instances),
      });
      return;
    }
    patchRotation({ enabled });
  };

  const setMarked = (instanceId: ProviderInstanceId, value: boolean) => {
    const others = marked.filter((id) => id !== instanceId);
    patchRotation({ instanceIds: value ? [...others, instanceId] : others });
  };

  const updateFallbackEntry = (index: number, next: ModelSelection) => {
    patchRotation({
      fallbackChain: rotation.fallbackChain.map((entry, idx) => (idx === index ? next : entry)),
    });
  };

  const moveFallbackEntry = (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= rotation.fallbackChain.length) return;
    const next = [...rotation.fallbackChain];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(targetIndex, 0, moved);
    patchRotation({ fallbackChain: next });
  };

  const removeFallbackEntry = (index: number) => {
    patchRotation({
      fallbackChain: rotation.fallbackChain.filter((_, idx) => idx !== index),
    });
  };

  const addFallbackEntry = () => {
    const entriesWithModels = entries.filter((entry) => entry.models.length > 0);
    const existingIds = new Set(rotation.fallbackChain.map((entry) => entry.instanceId));
    const candidate =
      entriesWithModels.find((entry) => entry.enabled && !existingIds.has(entry.instanceId)) ??
      entriesWithModels.find((entry) => entry.enabled) ??
      entriesWithModels[0];
    if (!candidate) return;
    const defaultModel = candidate.models[0]?.slug ?? "";
    if (!defaultModel) return;
    patchRotation({
      fallbackChain: [
        ...rotation.fallbackChain,
        createModelSelection(candidate.instanceId, defaultModel, []),
      ],
    });
  };

  const accountDescription = (account: RotationAccountRow): string | undefined => {
    if (!account.enabled) return gt`Disabled`;
    const parts: string[] = [];
    const identity = identities.get(account.instanceId);
    if (identity && (identityCounts.get(identity) ?? 0) >= 2 && account.email) {
      parts.push(account.email);
    }
    const status = serverProviders.find((provider) => provider.instanceId === account.instanceId);
    if (status) {
      const summary = summarizeProviderRemainingPercent(status, serverProviders, now);
      if (summary.exhausted) {
        parts.push(gt`Exhausted`);
      } else if (summary.remainingPercent !== null) {
        parts.push(gt`${{ percent: summary.remainingPercent }}% left`);
      }
    }
    return parts.length > 0 ? parts.join(" · ") : undefined;
  };

  const canAddFallback = entries.some((entry) => entry.models.length > 0);

  return (
    <SettingsSection id="account-rotation" title={gt`Account rotation`}>
      <SettingsRow
        serverScoped
        settingKeys={["accountRotation"]}
        {...searchableSetting("rotate-provider-accounts")}
        title={gt`Rotate accounts & auto-switch on usage limits`}
        description={gt`Start new threads on the marked account with the most usage left, and automatically switch active or delegated threads when a provider reaches its limit.`}
        control={
          <Switch
            aria-label={gt`Rotate accounts & auto-switch on usage limits`}
            checked={rotation.enabled}
            disabled={disabled}
            onCheckedChange={setEnabled}
          />
        }
      />
      {rotation.enabled ? (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["accountRotation"]}
            title={gt`Auto-switch active & delegated threads on usage limit`}
            description={gt`When a running turn hits a quota limit, continue it on the next healthy account via context handoff.`}
            control={
              <Switch
                aria-label={gt`Auto-switch active & delegated threads on usage limit`}
                checked={rotation.autoSwitchOnUsageLimit}
                disabled={disabled}
                onCheckedChange={(autoSwitchOnUsageLimit) =>
                  patchRotation({ autoSwitchOnUsageLimit })
                }
              />
            }
          />
          {[...groupedAccounts.entries()].map(([driver, driverAccounts]) => {
            const driverLabel = PROVIDER_DISPLAY_NAMES[driver] ?? driver;
            return driverAccounts.map((account) => (
              <SettingsRow
                key={account.instanceId}
                serverScoped
                settingKeys={["accountRotation"]}
                title={`${account.displayName} · ${driverLabel}`}
                description={accountDescription(account)}
                control={
                  <Switch
                    aria-label={gt`Include ${{ name: account.displayName }} in account rotation`}
                    checked={markedSet.has(account.instanceId)}
                    disabled={disabled}
                    onCheckedChange={(checked) => setMarked(account.instanceId, checked)}
                  />
                }
              />
            ));
          })}
          <SettingsRow
            serverScoped
            settingKeys={["accountRotation"]}
            title={gt`Cross-provider fallback chain`}
            description={gt`Used in order after all marked accounts in the current group run out of quota.`}
            control={
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled || !canAddFallback}
                onClick={addFallbackEntry}
              >
                <PlusIcon className="size-3.5" />
                <T>Add fallback</T>
              </Button>
            }
          />
          {fallbackRows.map(({ entry, index, key }) => {
            const entryProvider = entries.find(
              (candidate) => candidate.instanceId === entry.instanceId,
            );
            const modelOptions = getCustomModelOptionsByInstance(
              unifiedSettings,
              serverProviders,
              entry.instanceId,
              entry.model,
            );
            return (
              <SettingsRow
                key={key}
                serverScoped
                settingKeys={["accountRotation"]}
                title={entryProvider?.displayName ?? entry.instanceId}
                description={entry.model}
                control={
                  <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={entry.instanceId}
                      model={entry.model}
                      lockedProvider={null}
                      disabled={disabled}
                      instanceEntries={entries}
                      modelOptionsByInstance={modelOptions}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      triggerAriaLabel={gt`Fallback chain model`}
                      onInstanceModelChange={(instanceId, model) =>
                        updateFallbackEntry(index, pickModelSelection(entry, instanceId, model))
                      }
                    />
                    {entryProvider ? (
                      <TraitsPicker
                        provider={entryProvider.driverKind}
                        models={entryProvider.models}
                        model={entry.model}
                        modelOptions={entry.options ?? []}
                        allowPromptInjectedEffort={false}
                        disabled={disabled}
                        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                        onModelOptionsChange={(options) =>
                          updateFallbackEntry(
                            index,
                            createModelSelection(entry.instanceId, entry.model, options),
                          )
                        }
                      />
                    ) : null}
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Move fallback up`}
                      disabled={disabled || index === 0}
                      onClick={() => moveFallbackEntry(index, -1)}
                    >
                      <ArrowUpIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Move fallback down`}
                      disabled={disabled || index === rotation.fallbackChain.length - 1}
                      onClick={() => moveFallbackEntry(index, 1)}
                    >
                      <ArrowDownIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Remove fallback`}
                      disabled={disabled}
                      onClick={() => removeFallbackEntry(index)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                }
              />
            );
          })}
        </>
      ) : null}
    </SettingsSection>
  );
}
