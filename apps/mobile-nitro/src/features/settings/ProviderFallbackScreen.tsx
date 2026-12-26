import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import {
  addFallbackSelection,
  clampFallbackPercent,
  moveFallbackSelection,
  providerFallbackDeviceKeyAtom,
  removeFallbackSelection,
  sameModelTarget,
  updateProviderFallbackPolicy,
} from "@t3tools/client-runtime/providerFallback";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ProviderFallbackPolicy } from "@t3tools/contracts/settings";
import { msg, part, plural } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { prompt } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ActionRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import {
  MAX_PROVIDER_FALLBACK_MODELS,
  resolveEffectiveProviderFallback,
  resolveFallbackModelDisplay,
} from "./providerFallback.logic.ts";

type ScopeTab = "shared" | "device";

const PERCENT_STEP = 5;

function ProviderFallbackEnvironmentRow(props: {
  readonly environment: ProvidersEnvironment;
  readonly showEnvironmentLabel: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environment, showEnvironmentLabel } = props;
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(environment.environmentId)) ??
    environment.config?.settings ??
    null;
  const deviceKey = useAtomValue(providerFallbackDeviceKeyAtom(environment.environmentId));
  const { effectivePolicy, hasDeviceOverride } = resolveEffectiveProviderFallback(
    settings,
    deviceKey,
  );
  const count = effectivePolicy.order.length;
  const statusSummary = !effectivePolicy.enabled
    ? hasDeviceOverride
      ? m(msg("Off on this device"))
      : m(msg({ context: "provider fallback is turned off" })`Off`)
    : count === 0
      ? hasDeviceOverride
        ? m(msg("This device · No models"))
        : m(msg("No models"))
      : hasDeviceOverride
        ? m(
            msg`This device · ${plural(
              { count },
              { one: part`${{ count }} model`, other: part`${{ count }} models` },
            )}`,
          )
        : m(
            msg`${plural(
              { count },
              { one: part`${{ count }} model`, other: part`${{ count }} models` },
            )}`,
          );

  return (
    <GroupedRow
      icon={showEnvironmentLabel ? MACHINE_SYMBOLS[environment.machine] : "arrow.left.arrow.right"}
      title={showEnvironmentLabel ? environment.label : m(msg("Provider fallback"))}
      subtitle={
        showEnvironmentLabel
          ? statusSummary
          : m(msg("Switch to the next eligible model on a usage limit or low quota."))
      }
      {...(showEnvironmentLabel ? {} : { detail: statusSummary })}
      chevron
      onPress={() =>
        navigation.push("ProviderFallback", { environmentId: environment.environmentId })
      }
    />
  );
}

/** Entry into provider fallback routing for the connected environments in scope. */
export function ProviderFallbackSection(props: {
  readonly online: ReadonlyArray<ProvidersEnvironment>;
}) {
  const m = useMessages();
  if (props.online.length === 0) return null;
  const multiple = props.online.length > 1;
  return (
    <GroupedSection
      title={m(msg("Provider fallback"))}
      separated
      {...(multiple
        ? {
            footer: m(msg("Switch to the next eligible model on a usage limit or low quota.")),
          }
        : {})}
    >
      {props.online.map((environment) => (
        <ProviderFallbackEnvironmentRow
          key={environment.environmentId}
          environment={environment}
          showEnvironmentLabel={multiple}
        />
      ))}
    </GroupedSection>
  );
}

function SmallIconAction(props: {
  readonly icon: string;
  readonly accessibilityTitle: string;
  readonly color?: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={disabled}
      accessibilityTitle={props.accessibilityTitle}
      layout={{ width: 34, height: 34, alignItems: "center", justifyContent: "center" }}
      style={{
        background: theme.screen,
        cornerRadius: 17,
        opacity: disabled ? 0.35 : 1,
      }}
    >
      <Icon name={props.icon} size={15} color={props.color ?? theme.foreground} />
    </Pressable>
  );
}

function PercentStepperRow(props: {
  readonly title: string;
  readonly description: string;
  readonly value: number;
  readonly disabled: boolean;
  readonly onChange: (value: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const canDecrease = !props.disabled && props.value > 0;
  const canIncrease = !props.disabled && props.value < 100;
  const formatted = `${props.value}%`;

  const enterPercent = async () => {
    if (props.disabled) return;
    const raw = await prompt({
      title: props.title,
      message: m(msg("Enter a percentage from 0 to 100.")),
      initialValue: String(props.value),
      confirmText: m(msg("Save")),
    });
    if (raw === undefined) return;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed)) return;
    const clamped = clampFallbackPercent(parsed);
    if (clamped !== props.value) props.onChange(clamped);
  };

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 56,
        paddingLeft: 18,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={0}>
          {props.title}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {props.description}
        </Text>
      </View>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Pressable
          onPress={() => {
            if (canDecrease) props.onChange(clampFallbackPercent(props.value - PERCENT_STEP));
          }}
          disabled={!canDecrease}
          accessibilityTitle={m(msg`Decrease ${{ label: props.title }}`)}
          layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
          style={{ background: theme.subtle, cornerRadius: 16, opacity: canDecrease ? 1 : 0.4 }}
        >
          <Icon name="minus" size={14} color={theme.foreground} />
        </Pressable>
        <Pressable
          onPress={() => void enterPercent()}
          disabled={props.disabled}
          accessibilityTitle={m(msg`${{ label: props.title }}: ${{ value: formatted }}`)}
          layout={{
            minWidth: 56,
            height: 32,
            paddingLeft: 10,
            paddingRight: 10,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{ background: theme.subtle, cornerRadius: 10, opacity: props.disabled ? 0.5 : 1 }}
        >
          <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
            {formatted}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => {
            if (canIncrease) props.onChange(clampFallbackPercent(props.value + PERCENT_STEP));
          }}
          disabled={!canIncrease}
          accessibilityTitle={m(msg`Increase ${{ label: props.title }}`)}
          layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
          style={{ background: theme.subtle, cornerRadius: 16, opacity: canIncrease ? 1 : 0.4 }}
        >
          <Icon name="plus" size={14} color={theme.foreground} />
        </Pressable>
      </View>
    </View>
  );
}

/** Settings → Providers → Provider fallback: ordered fallback chain, thresholds, and device override. */
export function ProviderFallbackScreen() {
  const { environmentId } = useRoute().params as SettingsRoutes["ProviderFallback"];
  const m = useMessages();
  const theme = useTheme();
  const presentation = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId) ?? null,
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const liveSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const settings = liveSettings ?? config?.settings ?? null;
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const deviceKey = useAtomValue(providerFallbackDeviceKeyAtom(environmentId));

  const [scope, setScope] = useState<ScopeTab>("shared");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
  const connected = presentation?.connection.phase === "connected" && config !== null;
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
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Could not save provider fallback settings.")),
      );
    }
  };

  const targetKey = effectiveScope === "device" ? deviceKey : null;
  const patchEditingPolicy = (patch: Partial<ProviderFallbackPolicy>) => {
    if (editingPolicy === null) return;
    void savePolicy(targetKey, { ...editingPolicy, ...patch });
  };

  const openAddModelPicker = () => {
    if (
      disabled ||
      editingPolicy === null ||
      editingPolicy.order.length >= MAX_PROVIDER_FALLBACK_MODELS
    ) {
      return;
    }
    const existingOrder = editingPolicy.order;
    openModelPickerForDraft({
      environmentId,
      projectId: null,
      selection: null,
      runtimeMode: "full-access",
      hideRuntimeMode: true,
      onSelectModel: (selection) => {
        const picked = { instanceId: selection.instanceId, model: selection.model };
        if (existingOrder.some((entry) => sameModelTarget(entry, picked))) return;
        void savePolicy(targetKey, addFallbackSelection(editingPolicy, picked));
      },
      onUpdateRuntimeMode: () => {},
    });
  };

  if (!connected) {
    return (
      <SettingsPage>
        <Note>{m(msg("Connect this environment to edit provider fallback settings."))}</Note>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage>
      <Note>
        {m(
          msg(
            "Keep the current provider while it is healthy. Switch to the highest-priority eligible model on a confirmed usage limit or when remaining quota drops below your threshold.",
          ),
        )}
      </Note>
      {canWrite ? null : (
        <Note>
          {m(msg("This connection can view provider fallback settings but cannot change them."))}
        </Note>
      )}
      {managedLocked && managedPolicy !== undefined ? (
        <Note>{m(msg`Managed by ${{ organization: managedPolicy.organization }}.`)}</Note>
      ) : null}
      {error !== null ? <Note tone="danger">{error}</Note> : null}

      {deviceKey !== null ? (
        <View layout={{ gap: 8 }}>
          <SegmentedControl<ScopeTab>
            options={[
              { value: "shared", label: m(msg("Service default")) },
              { value: "device", label: m(msg("This device")) },
            ]}
            selected={effectiveScope}
            onSelect={setScope}
          />
          {effectiveScope === "shared" && hasDeviceOverride ? (
            <Note>
              {m(
                msg("This device currently uses its own override instead of the service default."),
              )}
            </Note>
          ) : null}
        </View>
      ) : null}

      {effectiveScope === "device" && editingPolicy === null ? (
        <GroupedSection
          title={m(msg("This device"))}
          separated
          footer={m(
            msg(
              "Following the service default. You can disable automatic routing on this device or customize its own policy.",
            ),
          )}
        >
          <ActionRow
            icon="slash.circle"
            title={m(msg("Disable routing on this device"))}
            disabled={disabled}
            onPress={() => void savePolicy(deviceKey, { ...sharedPolicy, enabled: false })}
          />
          <ActionRow
            icon="slider.horizontal.3"
            title={m(msg("Customize for this device"))}
            disabled={disabled}
            onPress={() => void savePolicy(deviceKey, { ...sharedPolicy })}
          />
        </GroupedSection>
      ) : editingPolicy !== null ? (
        <>
          <GroupedSection separated>
            <ToggleRow
              title={
                effectiveScope === "device"
                  ? m(msg("Enable on this device"))
                  : m(msg("Enable provider fallback"))
              }
              description={
                effectiveScope === "device"
                  ? m(msg("Turn off to disable automatic fallback routing on this device."))
                  : m(
                      msg(
                        "Automatically switch when the active provider hits a limit or low quota.",
                      ),
                    )
              }
              value={editingPolicy.enabled}
              disabled={disabled}
              onChange={(enabled) => patchEditingPolicy({ enabled })}
            />
            <ToggleRow
              title={m(msg("Offer reset credit before switching"))}
              description={m(
                msg(
                  "Try one automatic usage-limit reset credit before falling back to another provider.",
                ),
              )}
              value={editingPolicy.autoRedeem}
              disabled={disabled}
              onChange={(autoRedeem) => patchEditingPolicy({ autoRedeem })}
            />
            <ToggleRow
              title={m(msg("Include main threads"))}
              description={m(
                msg("Apply automatic provider fallback to main threads in addition to subagents."),
              )}
              value={editingPolicy.includeMainThreads}
              disabled={disabled}
              onChange={(includeMainThreads) => patchEditingPolicy({ includeMainThreads })}
            />
          </GroupedSection>

          <GroupedSection
            title={m(msg("Priority order"))}
            separated
            footer={
              editingPolicy.order.length >= MAX_PROVIDER_FALLBACK_MODELS
                ? m(msg`Maximum of ${{ count: MAX_PROVIDER_FALLBACK_MODELS }} models reached.`)
                : m(
                    msg(
                      "Checked from top to bottom. The highest-priority eligible model is chosen.",
                    ),
                  )
            }
          >
            {editingPolicy.order.length === 0 ? (
              <View
                layout={{
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 14,
                  paddingBottom: 14,
                }}
              >
                <Text fontSize={15} color={theme.muted}>
                  {m(msg("No fallback models configured."))}
                </Text>
              </View>
            ) : (
              editingPolicy.order.map((selection, index) => {
                const display = resolveFallbackModelDisplay(selection, config);
                const detailParts = [
                  display.providerLabel,
                  ...(display.effortLabel ? [display.effortLabel] : []),
                  ...(display.unavailable ? [m(msg("Unavailable"))] : []),
                ].join(" · ");
                return (
                  <View
                    key={`${selection.instanceId}:${selection.model}`}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      minHeight: 56,
                      paddingLeft: 16,
                      paddingRight: 12,
                      paddingTop: 10,
                      paddingBottom: 10,
                    }}
                  >
                    <Text
                      fontSize={13}
                      fontWeight="medium"
                      color={theme.muted}
                      layout={{ width: 18 }}
                    >
                      {String(index + 1)}
                    </Text>
                    <View layout={{ width: 20, height: 20 }}>
                      {display.driver !== null ? (
                        <ProviderIcon driver={display.driver} iconUrl={display.iconUrl} size={20} />
                      ) : (
                        <Icon name="robot" size={18} color={theme.iconMuted} />
                      )}
                      {display.accentColor === undefined ? null : (
                        <View
                          layout={{
                            position: "absolute",
                            right: -3,
                            bottom: -3,
                            width: 8,
                            height: 8,
                          }}
                          style={{ background: display.accentColor, cornerRadius: 4 }}
                        />
                      )}
                    </View>
                    <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text
                        fontSize={16}
                        fontWeight="medium"
                        color={theme.foreground}
                        numberOfLines={1}
                        ellipsizeMode="tail"
                      >
                        {display.modelLabel}
                      </Text>
                      <Text
                        fontSize={13}
                        color={display.unavailable ? theme.warningForeground : theme.muted}
                        numberOfLines={1}
                        ellipsizeMode="tail"
                      >
                        {detailParts}
                      </Text>
                    </View>
                    <SmallIconAction
                      icon="arrow.up"
                      accessibilityTitle={m(msg`Move ${{ model: display.modelLabel }} up`)}
                      disabled={disabled || index === 0}
                      onPress={() =>
                        void savePolicy(
                          targetKey,
                          moveFallbackSelection(editingPolicy, index, index - 1),
                        )
                      }
                    />
                    <SmallIconAction
                      icon="arrow.down"
                      accessibilityTitle={m(msg`Move ${{ model: display.modelLabel }} down`)}
                      disabled={disabled || index === editingPolicy.order.length - 1}
                      onPress={() =>
                        void savePolicy(
                          targetKey,
                          moveFallbackSelection(editingPolicy, index, index + 1),
                        )
                      }
                    />
                    <SmallIconAction
                      icon="trash"
                      color={theme.danger}
                      accessibilityTitle={m(msg`Remove ${{ model: display.modelLabel }}`)}
                      disabled={disabled}
                      onPress={() =>
                        void savePolicy(targetKey, removeFallbackSelection(editingPolicy, index))
                      }
                    />
                  </View>
                );
              })
            )}
            <ActionRow
              icon="plus"
              title={m(msg("Add model"))}
              disabled={disabled || editingPolicy.order.length >= MAX_PROVIDER_FALLBACK_MODELS}
              onPress={openAddModelPicker}
            />
          </GroupedSection>

          <GroupedSection title={m(msg("Thresholds"))} separated>
            <PercentStepperRow
              title={m(msg("Switch below"))}
              description={m(msg("Switch when the current provider has less than this remaining."))}
              value={editingPolicy.switchBelowPercent}
              disabled={disabled}
              onChange={(switchBelowPercent) => patchEditingPolicy({ switchBelowPercent })}
            />
            <PercentStepperRow
              title={m(msg("Minimum destination"))}
              description={m(
                msg("Only switch to a model with at least this percentage remaining."),
              )}
              value={editingPolicy.minimumTargetPercent}
              disabled={disabled}
              onChange={(minimumTargetPercent) => patchEditingPolicy({ minimumTargetPercent })}
            />
          </GroupedSection>

          {effectiveScope === "device" ? (
            <Button
              label={m(msg("Revert to service default"))}
              tone="secondary"
              disabled={disabled || !hasDeviceOverride}
              onPress={() => void savePolicy(deviceKey, null)}
            />
          ) : null}
        </>
      ) : null}
    </SettingsPage>
  );
}
