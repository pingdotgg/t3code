import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  addFallbackSelection,
  clampFallbackPercent,
  moveFallbackSelection,
  providerFallbackDeviceKeyAtom,
  removeFallbackSelection,
  sameModelTarget,
  updateProviderFallbackPolicy,
} from "@t3tools/client-runtime/providerFallback";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderFallbackPolicy } from "@t3tools/contracts/settings";
import type { StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, ScrollView, type TextInputInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SearchField } from "../../components/ui/SearchField";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { buildModelOptions, groupByProvider, type ModelOption } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  MAX_PROVIDER_FALLBACK_MODELS,
  resolveEffectiveProviderFallback,
  resolveFallbackModelDisplay,
} from "./providerFallback.logic";

type ScopeTab = "shared" | "device";

const PERCENT_STEP = 5;

function PercentStepperRow(props: {
  readonly label: string;
  readonly description: string;
  readonly value: number;
  readonly disabled: boolean;
  readonly onChange: (value: number) => void;
}) {
  const gt = useGT();
  const adjust = (delta: number) => {
    if (props.disabled) return;
    const next = clampFallbackPercent(props.value + delta);
    if (next !== props.value) {
      void Haptics.selectionAsync();
      props.onChange(next);
    }
  };
  const openPrompt = () => {
    if (props.disabled) return;
    void Dialog.prompt({
      title: props.label,
      message: gt`Enter a percentage from 0 to 100.`,
      initialValue: String(props.value),
      confirmText: gt`Save`,
      onConfirm: (raw) => {
        const parsed = Number(raw.trim());
        if (!Number.isFinite(parsed)) return;
        const clamped = clampFallbackPercent(parsed);
        if (clamped !== props.value) props.onChange(clamped);
      },
    });
  };
  const formatted = `${props.value}%`;
  return (
    <View className="flex-row items-center gap-3 px-4 py-3">
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="body" className="text-foreground">
          {props.label}
        </Text>
        <Text textRole="footnote" className="text-foreground-muted">
          {props.description}
        </Text>
      </View>
      <View className="shrink-0 flex-row items-center gap-1">
        <IconButton
          icon="minus"
          accessibilityLabel={gt`Decrease ${{ label: props.label }}`}
          disabled={props.disabled || props.value <= 0}
          onPress={() => adjust(-PERCENT_STEP)}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`${{ label: props.label }}: ${{ value: formatted }}`}
          accessibilityHint={gt`Enter a percentage from 0 to 100`}
          accessibilityState={{ disabled: props.disabled }}
          disabled={props.disabled}
          onPress={openPrompt}
          className="min-h-11 min-w-14 items-center justify-center rounded-xl bg-subtle px-2.5 active:opacity-70 disabled:opacity-45"
        >
          <Text
            textRole="body"
            className="font-t3-medium text-foreground"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {formatted}
          </Text>
        </Pressable>
        <IconButton
          icon="plus"
          accessibilityLabel={gt`Increase ${{ label: props.label }}`}
          disabled={props.disabled || props.value >= 100}
          onPress={() => adjust(PERCENT_STEP)}
        />
      </View>
    </View>
  );
}

function FallbackModelPickerSheet(props: {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly existingOrder: ReadonlyArray<ModelSelection>;
  readonly onPick: (selection: ModelSelection) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const config = useEnvironmentServerConfig(props.environmentId);
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<TextInputInstance>(null);
  const allOptions = buildModelOptions(config, null, undefined, null);
  const needle = query.trim().toLowerCase();
  const filtered =
    needle.length === 0
      ? allOptions
      : allOptions.filter(
          (option) =>
            option.label.toLowerCase().includes(needle) ||
            option.slug.toLowerCase().includes(needle) ||
            option.providerLabel.toLowerCase().includes(needle),
        );
  const groups = groupByProvider(filtered);

  const pick = (option: ModelOption) => {
    void Haptics.selectionAsync();
    props.onPick({
      instanceId: option.selection.instanceId,
      model: option.selection.model,
    });
  };

  return (
    <Sheet title={gt`Add fallback model`} fullHeight open={props.open} onClose={props.onClose}>
      <View className="flex-1 bg-sheet">
        <View className="px-4 pt-3 pb-2">
          <SearchField
            inputRef={searchInputRef}
            value={query}
            onChangeText={setQuery}
            placeholder={gt`Find a provider or model`}
            accessibilityLabel={gt`Find a provider or model`}
            clearAccessibilityLabel={gt`Clear search`}
          />
        </View>
        <ScrollView
          className="flex-1"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerClassName="gap-5 px-4 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
        >
          {groups.length === 0 ? (
            <Text textRole="body" className="px-2 pt-4 text-center text-foreground-muted">
              {allOptions.length === 0
                ? gt`No ready providers or models available.`
                : gt`No matching models.`}
            </Text>
          ) : (
            groups.map((group) => (
              <SettingsSection key={group.providerKey} title={group.providerLabel} separated>
                {group.models.map((option) => {
                  const existingIndex = props.existingOrder.findIndex((entry) =>
                    sameModelTarget(entry, option.selection),
                  );
                  const alreadyAdded = existingIndex >= 0;
                  return (
                    <Pressable
                      key={option.key}
                      accessibilityRole="button"
                      accessibilityLabel={`${option.providerLabel}, ${option.label}`}
                      accessibilityState={{ disabled: alreadyAdded, selected: alreadyAdded }}
                      disabled={alreadyAdded}
                      onPress={() => pick(option)}
                      className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70 disabled:opacity-55"
                    >
                      {option.providerBadge?.showBadge ? (
                        <ProviderInstanceIcon
                          provider={option.providerDriver}
                          iconUrl={option.providerIconUrl}
                          displayName={option.providerLabel}
                          accentColor={option.providerBadge.accentColor}
                          badgeText={option.providerBadge.initials}
                          showBadge
                          size={20}
                        />
                      ) : (
                        <ProviderIcon
                          provider={option.providerDriver}
                          iconUrl={option.providerIconUrl}
                          size={20}
                        />
                      )}
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text
                          textRole="body"
                          numberOfLines={1}
                          className="font-t3-medium text-foreground"
                        >
                          {option.label}
                        </Text>
                        {option.slug !== option.label ? (
                          <Text
                            textRole="footnote"
                            numberOfLines={1}
                            className="text-foreground-muted"
                          >
                            {option.slug}
                          </Text>
                        ) : null}
                      </View>
                      {alreadyAdded ? (
                        <View className="flex-row items-center gap-1">
                          <Text
                            textRole="footnote"
                            className="font-t3-medium text-foreground-muted"
                          >
                            {`#${existingIndex + 1}`}
                          </Text>
                          <SymbolView
                            name="checkmark"
                            size={15}
                            tintColorClassName="accent-foreground-muted"
                          />
                        </View>
                      ) : (
                        <SymbolView
                          name="plus"
                          size={16}
                          tintColorClassName="accent-primary-text"
                        />
                      )}
                    </Pressable>
                  );
                })}
              </SettingsSection>
            ))
          )}
        </ScrollView>
      </View>
    </Sheet>
  );
}

/** Settings → Providers → Provider fallback: ordered fallback chain, thresholds, and device override. */
export function SettingsProviderFallbackRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { presentationById } = useEnvironments();
  const environment = presentationById.get(environmentId);
  const config = useEnvironmentServerConfig(environmentId);
  const liveSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const settings = liveSettings ?? config?.settings ?? null;
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const deviceKey = useAtomValue(providerFallbackDeviceKeyAtom(environmentId));

  const [scope, setScope] = useState<ScopeTab>("shared");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const effectiveScope: ScopeTab = deviceKey === null ? "shared" : scope;
  const { sharedPolicy, deviceOverride, hasDeviceOverride } = resolveEffectiveProviderFallback(
    settings,
    deviceKey,
  );
  const editingPolicy: ProviderFallbackPolicy | null =
    effectiveScope === "device" ? deviceOverride : sharedPolicy;

  const managedPolicy = config?.managedPolicy;
  const managedLocked =
    effectiveScope === "device"
      ? isManagedSettingPath(managedPolicy, "providerFallbackByDevice")
      : isManagedSettingPath(managedPolicy, "providerFallback");
  const connected = environment?.connection.phase === "connected" && config !== null;
  const disabled = !connected || !canWrite || managedLocked || saving;

  const savePolicy = async (
    targetDeviceKey: string | null,
    nextPolicy: ProviderFallbackPolicy | null,
  ) => {
    if (disabled) return;
    setSaving(true);
    setError(null);
    const latest =
      appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)) ?? settings;
    const latestResolved = resolveEffectiveProviderFallback(latest, deviceKey);
    const patch = updateProviderFallbackPolicy(
      latestResolved.settingsArg,
      targetDeviceKey,
      nextPolicy,
    );
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not save provider fallback settings.`,
      );
    }
  };

  const targetKey = effectiveScope === "device" ? deviceKey : null;
  const patchEditingPolicy = (patch: Partial<ProviderFallbackPolicy>) => {
    if (editingPolicy === null) return;
    void savePolicy(targetKey, { ...editingPolicy, ...patch });
  };

  const title = gt`Provider fallback`;
  const subtitle = environment?.entry.target.label;

  return (
    <SettingsScreen title={title} subtitle={subtitle}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 24 }}
      >
        {!connected ? (
          <Text textRole="body" className="px-2 text-foreground-muted">
            {gt`Connect this environment to edit provider fallback settings.`}
          </Text>
        ) : (
          <>
            <Text textRole="footnote" className="px-2 text-foreground-muted">
              {gt`Keep the current provider while it is healthy. Switch to the highest-priority eligible model on a confirmed usage limit or when remaining quota drops below your threshold.`}
            </Text>

            {!canWrite ? (
              <Text textRole="footnote" className="px-2 text-foreground-muted">
                {gt`This connection can view provider fallback settings but cannot change them.`}
              </Text>
            ) : null}

            {managedLocked && managedPolicy !== undefined ? (
              <Text textRole="footnote" className="px-2 text-foreground-muted">
                {gt`Managed by ${{ organization: managedPolicy.organization }}.`}
              </Text>
            ) : null}

            {error !== null ? (
              <Text
                textRole="footnote"
                accessibilityRole="alert"
                className="px-2 text-danger-foreground"
              >
                {error}
              </Text>
            ) : null}

            {deviceKey !== null ? (
              <View className="gap-2">
                <SegmentedControl<ScopeTab>
                  role="tab"
                  options={[
                    { value: "shared", label: gt`Service default` },
                    { value: "device", label: gt`This device` },
                  ]}
                  selected={effectiveScope}
                  onSelect={setScope}
                />
                {effectiveScope === "shared" && hasDeviceOverride ? (
                  <Text textRole="footnote" className="px-2 text-foreground-muted">
                    {gt`This device currently uses its own override instead of the service default.`}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {effectiveScope === "device" && editingPolicy === null ? (
              <SettingsSection
                title={gt`This device`}
                separated
                footer={gt`Following the service default. You can disable automatic routing on this device or customize its own policy.`}
              >
                <ListActionRow
                  icon="slash.circle"
                  label={gt`Disable routing on this device`}
                  disabled={disabled}
                  onPress={() => void savePolicy(deviceKey, { ...sharedPolicy, enabled: false })}
                />
                <ListActionRow
                  icon="slider.horizontal.3"
                  label={gt`Customize for this device`}
                  disabled={disabled}
                  onPress={() => void savePolicy(deviceKey, { ...sharedPolicy })}
                />
              </SettingsSection>
            ) : editingPolicy !== null ? (
              <>
                <SettingsSection separated>
                  <SettingsSwitchRow
                    icon="arrow.left.arrow.right"
                    label={
                      effectiveScope === "device"
                        ? gt`Enable on this device`
                        : gt`Enable provider fallback`
                    }
                    subtitle={
                      effectiveScope === "device"
                        ? gt`Turn off to disable automatic fallback routing on this device.`
                        : gt`Automatically switch when the active provider hits a limit or low quota.`
                    }
                    value={editingPolicy.enabled}
                    disabled={disabled}
                    onValueChange={(enabled) => patchEditingPolicy({ enabled })}
                  />
                  <SettingsSwitchRow
                    icon="bolt.circle"
                    label={gt`Offer reset credit before switching`}
                    subtitle={gt`Try one automatic usage-limit reset credit before falling back to another provider.`}
                    value={editingPolicy.autoRedeem}
                    disabled={disabled}
                    onValueChange={(autoRedeem) => patchEditingPolicy({ autoRedeem })}
                  />
                  <SettingsSwitchRow
                    icon="text.bubble"
                    label={gt`Include main threads`}
                    subtitle={gt`Apply automatic provider fallback to main threads in addition to subagents.`}
                    value={editingPolicy.includeMainThreads}
                    disabled={disabled}
                    onValueChange={(includeMainThreads) =>
                      patchEditingPolicy({ includeMainThreads })
                    }
                  />
                </SettingsSection>

                <SettingsSection
                  title={gt`Priority order`}
                  separated
                  footer={
                    editingPolicy.order.length >= MAX_PROVIDER_FALLBACK_MODELS
                      ? gt`Maximum of ${{ count: MAX_PROVIDER_FALLBACK_MODELS }} models reached.`
                      : gt`Checked from top to bottom. The highest-priority eligible model is chosen.`
                  }
                >
                  {editingPolicy.order.length === 0 ? (
                    <Text textRole="body" className="px-4 py-3 text-foreground-muted">
                      {gt`No fallback models configured.`}
                    </Text>
                  ) : (
                    editingPolicy.order.map((selection, index) => {
                      const display = resolveFallbackModelDisplay(selection, config);
                      const detailParts = [
                        display.providerLabel,
                        ...(display.effortLabel ? [display.effortLabel] : []),
                        ...(display.unavailable ? [gt`Unavailable`] : []),
                      ].join(" · ");
                      return (
                        <View
                          key={`${selection.instanceId}:${selection.model}`}
                          className="flex-row items-center gap-2.5 py-2.5 ps-4 pe-1"
                        >
                          <Text
                            textRole="footnote"
                            className="w-5 font-t3-medium text-foreground-muted"
                            style={{ fontVariant: ["tabular-nums"] }}
                          >
                            {index + 1}
                          </Text>
                          {display.driver !== null ? (
                            display.showBadge ? (
                              <ProviderInstanceIcon
                                provider={display.driver}
                                iconUrl={display.iconUrl}
                                displayName={display.providerLabel}
                                accentColor={display.accentColor}
                                badgeText={display.initials}
                                showBadge
                                size={20}
                              />
                            ) : (
                              <ProviderIcon
                                provider={display.driver}
                                iconUrl={display.iconUrl}
                                size={20}
                              />
                            )
                          ) : (
                            <SymbolView
                              name="robot"
                              size={18}
                              tintColorClassName="accent-icon-muted"
                            />
                          )}
                          <View className="min-w-0 flex-1 gap-0.5">
                            <Text
                              textRole="body"
                              numberOfLines={1}
                              className="font-t3-medium text-foreground"
                            >
                              {display.modelLabel}
                            </Text>
                            <Text
                              textRole="footnote"
                              numberOfLines={1}
                              className={
                                display.unavailable
                                  ? "text-warning-foreground"
                                  : "text-foreground-muted"
                              }
                            >
                              {detailParts}
                            </Text>
                          </View>
                          <View className="flex-row items-center">
                            <IconButton
                              icon="arrow.up"
                              accessibilityLabel={gt`Move ${{ model: display.modelLabel }} up`}
                              disabled={disabled || index === 0}
                              onPress={() => {
                                void Haptics.selectionAsync();
                                void savePolicy(
                                  targetKey,
                                  moveFallbackSelection(editingPolicy, index, index - 1),
                                );
                              }}
                            />
                            <IconButton
                              icon="arrow.down"
                              accessibilityLabel={gt`Move ${{ model: display.modelLabel }} down`}
                              disabled={disabled || index === editingPolicy.order.length - 1}
                              onPress={() => {
                                void Haptics.selectionAsync();
                                void savePolicy(
                                  targetKey,
                                  moveFallbackSelection(editingPolicy, index, index + 1),
                                );
                              }}
                            />
                            <IconButton
                              icon="trash"
                              tintColorClassName="accent-danger-foreground"
                              accessibilityLabel={gt`Remove ${{ model: display.modelLabel }}`}
                              disabled={disabled}
                              onPress={() => {
                                void Haptics.selectionAsync();
                                void savePolicy(
                                  targetKey,
                                  removeFallbackSelection(editingPolicy, index),
                                );
                              }}
                            />
                          </View>
                        </View>
                      );
                    })
                  )}
                  <ListActionRow
                    icon="plus"
                    label={gt`Add model`}
                    disabled={
                      disabled || editingPolicy.order.length >= MAX_PROVIDER_FALLBACK_MODELS
                    }
                    onPress={() => setPickerOpen(true)}
                  />
                </SettingsSection>

                <SettingsSection title={gt`Thresholds`} separated>
                  <PercentStepperRow
                    label={gt`Switch below`}
                    description={gt`Switch when the current provider has less than this remaining.`}
                    value={editingPolicy.switchBelowPercent}
                    disabled={disabled}
                    onChange={(switchBelowPercent) => patchEditingPolicy({ switchBelowPercent })}
                  />
                  <PercentStepperRow
                    label={gt`Minimum destination`}
                    description={gt`Only switch to a model with at least this percentage remaining.`}
                    value={editingPolicy.minimumTargetPercent}
                    disabled={disabled}
                    onChange={(minimumTargetPercent) =>
                      patchEditingPolicy({ minimumTargetPercent })
                    }
                  />
                </SettingsSection>

                {effectiveScope === "device" ? (
                  <View className="items-center pt-1">
                    <Button
                      label={gt`Revert to service default`}
                      tone="text"
                      disabled={disabled || !hasDeviceOverride}
                      onPress={() => void savePolicy(deviceKey, null)}
                    />
                  </View>
                ) : null}
              </>
            ) : null}
          </>
        )}
      </ScreenScrollView>
      {pickerOpen && editingPolicy !== null ? (
        <FallbackModelPickerSheet
          open={pickerOpen}
          environmentId={environmentId}
          existingOrder={editingPolicy.order}
          onPick={(selection) => {
            setPickerOpen(false);
            void savePolicy(targetKey, addFallbackSelection(editingPolicy, selection));
          }}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}
    </SettingsScreen>
  );
}
