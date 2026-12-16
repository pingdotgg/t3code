import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  BOT_ACTIVITY_WINDOWS,
  BOT_ICON_IDS,
  DEFAULT_BOT_NAME,
  effectiveBotName,
  type BotActivityWindow,
  type BotIconId,
  type EnvironmentId,
  type ModelSelection,
  type ServerConfig as T3ServerConfig,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadId,
} from "@t3tools/contracts";
import { LegendList } from "@legendapp/list/react-native";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { buildModelOptions } from "../../lib/modelOptions";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotPetIcon } from "../bot/BotPetIcon";
import { botSymbolName } from "../bot/bot.logic";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const BOT_ICON_LABELS: Readonly<Record<BotIconId, string | Msg>> = {
  cat: msg({ context: "pet bot icon" })`Cat`,
  paw: msg({ context: "pet bot icon" })`Cat paw`,
  dog: msg({ context: "pet bot icon" })`Dog`,
  rabbit: msg({ context: "pet bot icon" })`Rabbit`,
  bird: msg({ context: "pet bot icon" })`Bird`,
  squirrel: msg({ context: "pet bot icon" })`Squirrel`,
  turtle: msg({ context: "pet bot icon" })`Turtle`,
  fish: msg({ context: "pet bot icon" })`Fish`,
  bot: msg({ context: "pet bot icon" })`Robot`,
};

/** Three fixed rows of three keep the picker from wrapping under Android's Yoga layout. */
const BOT_ICON_ROWS = [
  BOT_ICON_IDS.slice(0, 3),
  BOT_ICON_IDS.slice(3, 6),
  BOT_ICON_IDS.slice(6, 9),
] as const;

const BOT_ACTIVITY_WINDOW_LABELS: Readonly<Record<BotActivityWindow, string | Msg>> = {
  "1h": msg`Last hour`,
  "6h": msg`Last 6 hours`,
  "24h": msg`Last 24 hours`,
  "7d": msg`Last 7 days`,
  all: msg`All history`,
};

/**
 * Picks the one connected environment this page edits. A manual switch in the page wins, then the
 * environment the page was pushed for, then a single Settings filter selection, then the first
 * Bot-enabled environment inside the Settings filter (the row the list showed), then the first
 * Bot-enabled environment overall (as Web does), and finally the first connected environment.
 */
export function resolveBotSettingsTarget(input: {
  readonly availableTargets: readonly SettingsTarget[];
  readonly filterSelectedTargets: readonly SettingsTarget[];
  readonly selectedEnvironmentId: EnvironmentId | undefined;
  readonly routeEnvironmentId: EnvironmentId | undefined;
}): SettingsTarget | null {
  const { availableTargets, filterSelectedTargets, selectedEnvironmentId, routeEnvironmentId } =
    input;
  const byId = (environmentId: EnvironmentId | undefined) =>
    environmentId === undefined
      ? undefined
      : availableTargets.find((target) => target.environmentId === environmentId);

  const manuallySelected = byId(selectedEnvironmentId);
  if (manuallySelected !== undefined) return manuallySelected;
  const routed = byId(routeEnvironmentId);
  if (routed !== undefined) return routed;
  const filtered =
    filterSelectedTargets.length === 1 ? byId(filterSelectedTargets[0]?.environmentId) : undefined;
  if (filtered !== undefined) return filtered;
  // Stay inside the Settings filter: the list row showed the first Bot-enabled environment there,
  // so jumping to a global one would open a different environment than the tapped row.
  const filteredBotEnabled = filterSelectedTargets
    .map((target) => byId(target.environmentId))
    .find((target) => target?.serverConfig.settings.botEnabled === true);
  if (filteredBotEnabled !== undefined) return filteredBotEnabled;
  return (
    availableTargets.find((target) => target.serverConfig.settings.botEnabled === true) ??
    availableTargets[0] ??
    null
  );
}

function BotNameField(props: {
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const draft = useRef<{ text: string; over: string } | null>(null);
  const save = useEffectEvent(() => {
    const edit = draft.current;
    draft.current = null;
    if (edit === null || edit.over !== props.value) return;
    const next = effectiveBotName(edit.text);
    if (next !== props.value) props.onChange(next);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent name edit when Android Back unmounts the field without ending editing
  useEffect(() => () => save(), []);
  return (
    <AppTextInput
      key={props.value}
      accessibilityLabel={gt`Assistant name`}
      defaultValue={props.value}
      placeholder={DEFAULT_BOT_NAME}
      editable={!props.disabled}
      maxLength={80}
      returnKeyType="done"
      className="min-h-14 rounded-xl border border-border px-3 py-2.5 text-base text-foreground"
      onChangeText={(text) => {
        draft.current = { text, over: props.value };
      }}
      onEndEditing={() => save()}
      onSubmitEditing={() => save()}
    />
  );
}

function BotCustomInstructionsField(props: {
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  return (
    <AppTextInput
      accessibilityLabel={gt`Custom instructions`}
      value={props.value}
      placeholder={gt`Add personality, preferences, or standing instructions…`}
      editable={!props.disabled}
      multiline
      numberOfLines={4}
      maxLength={16000}
      textAlignVertical="top"
      className="min-h-28 rounded-xl border border-border px-3 py-2.5 text-base text-foreground"
      onChangeText={props.onChange}
    />
  );
}

function sameModelSelection(a: ModelSelection | null, b: ModelSelection | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.instanceId === b.instanceId && a.model === b.model;
}

function BotWechatBindingSection(props: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly botThreadId: ThreadId | null;
  readonly wechatEnabled: boolean;
  readonly switchDisabled: boolean;
  readonly onEnabledChange: (value: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const canMutateWechat = useAtomValue(
    serverEnvironment.mutateWechat.permissionAtom(props.environmentId),
  );
  const canEnsureBot = useAtomValue(
    serverEnvironment.ensureBot.permissionAtom(props.environmentId),
  );
  const query = useEnvironmentQuery(
    canMutateWechat && props.wechatEnabled
      ? serverEnvironment.wechat({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const mutateWechat = useAtomCommand(serverEnvironment.mutateWechat, { reportFailure: false });
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const [binding, setBinding] = useState(false);

  const state = query.data;
  const isPaired = Boolean(state?.botId);
  const isBoundToBot =
    isPaired &&
    (state?.threadId === null ||
      (props.botThreadId !== null && state?.threadId === props.botThreadId));

  const openWechatSettings = () => {
    navigation.navigate("SettingsSharingAccess", { environmentId: props.environmentId });
  };

  const handleBindToBot = async () => {
    if (binding || !canMutateWechat || !state?.botId) return;
    setBinding(true);
    let targetThreadId = props.botThreadId;
    if (targetThreadId === null) {
      if (!canEnsureBot) {
        setBinding(false);
        Dialog.alert(gt`Could not bind WeChat`, gt`Permission required to start the assistant.`);
        return;
      }
      const ensured = await ensureBot({ environmentId: props.environmentId, input: {} });
      if (ensured._tag !== "Success") {
        setBinding(false);
        if (!isAtomCommandInterrupted(ensured)) {
          Dialog.alert(
            gt`Could not bind WeChat`,
            errorDisplayMessage(squashAtomCommandFailure(ensured), m) ??
              m(msg("An error occurred.")),
          );
        }
        return;
      }
      targetThreadId = ensured.value.threadId;
    }
    const result = await mutateWechat({
      environmentId: props.environmentId,
      input: {
        type: "configure",
        threadId: targetThreadId,
        pushEnabled: true,
        pushAllThreads: state.pushAllThreads,
      },
    });
    setBinding(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not bind WeChat`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    }
  };

  return (
    <SettingsSection title={gt`WeChat`}>
      <SettingsSwitchRow
        icon="bubble.left.and.bubble.right"
        label={gt`Enable WeChat connection`}
        subtitle={gt`Connect WeChat to chat with ${{ name: props.botName }} and receive updates remotely.`}
        value={props.wechatEnabled}
        disabled={props.switchDisabled}
        onValueChange={props.onEnabledChange}
      />
      {props.wechatEnabled ? (
        <View className="gap-3 p-4">
          <Text className="text-sm text-foreground-muted">
            {!canMutateWechat
              ? gt`Access management permission required to configure WeChat.`
              : !state
                ? gt`Checking WeChat connection…`
                : !isPaired
                  ? gt`Connect WeChat to chat with ${{ name: props.botName }} and receive updates remotely.`
                  : isBoundToBot
                    ? gt`WeChat is bound to ${{ name: props.botName }}. Messages and summaries will be delivered there.`
                    : gt`WeChat is connected. Bind it directly to ${{ name: props.botName }} to chat from WeChat.`}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {isPaired && !isBoundToBot ? (
              <Button
                label={gt`Bind WeChat to ${{ name: props.botName }}`}
                loading={binding}
                disabled={!canMutateWechat}
                onPress={() => void handleBindToBot()}
              />
            ) : null}
            <Button
              label={isPaired ? gt`Manage WeChat` : gt`Connect WeChat`}
              tone={isPaired && !isBoundToBot ? "secondary" : "primary"}
              onPress={openWechatSettings}
            />
          </View>
        </View>
      ) : null}
    </SettingsSection>
  );
}

function BotModelPickerSheet(props: {
  readonly serverConfig: T3ServerConfig;
  readonly selectedModel: ModelSelection | null;
  readonly autoLabel?: string;
  readonly autoSubtitle?: string;
  readonly onSelect: (selection: ModelSelection | null) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const options = buildModelOptions(
    props.serverConfig,
    props.selectedModel,
    undefined,
    null,
  ).filter((option) => !option.isUnavailable && !option.isHidden);
  type PickerRow =
    | { readonly kind: "auto"; readonly key: string }
    | { readonly kind: "model"; readonly key: string; readonly option: (typeof options)[number] };
  const rows: readonly PickerRow[] = [
    { kind: "auto", key: "__auto__" },
    ...options.map((option) => ({ kind: "model" as const, key: option.key, option })),
  ];
  return (
    <Sheet title={gt`Model`} onClose={props.onClose} expanded>
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={rows}
        estimatedItemSize={64}
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        keyExtractor={(row) => row.key}
        renderItem={({ item: row }) =>
          row.kind === "auto" ? (
            <SelectionRow
              title={props.autoLabel ?? gt`Automatic`}
              subtitle={props.autoSubtitle ?? gt`Use the environment's default ready model`}
              selected={props.selectedModel === null}
              onPress={() => {
                props.onSelect(null);
                props.onClose();
              }}
            />
          ) : (
            <SelectionRow
              title={row.option.label}
              subtitle={row.option.providerLabel}
              selected={sameModelSelection(props.selectedModel, row.option.selection)}
              onPress={() => {
                props.onSelect(row.option.selection);
                props.onClose();
              }}
            />
          )
        }
      />
    </Sheet>
  );
}

export function SettingsBotRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId?: EnvironmentId } | undefined>) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { themeVariables } = useAppearancePreferences();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const writableEnvironments = useEnvironmentsWithScope(availableTargets, AuthSettingsWriteScope);

  const routeEnvironmentId = route.params?.environmentId;
  // A manual switch belongs to the route it was made on, so a new route parameter drops it.
  const [manualSelection, setManualSelection] = useState<{
    readonly forRouteEnvironmentId: EnvironmentId | undefined;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const selectedEnvironmentId =
    manualSelection !== null && manualSelection.forRouteEnvironmentId === routeEnvironmentId
      ? manualSelection.environmentId
      : undefined;
  const activeEnvironment = resolveBotSettingsTarget({
    availableTargets,
    filterSelectedTargets: selectedTargets,
    selectedEnvironmentId,
    routeEnvironmentId,
  });
  const activeEnvironmentId = activeEnvironment?.environmentId ?? null;
  const scopedTarget =
    activeEnvironment === null
      ? null
      : (resolveMobileSettingsTargets([activeEnvironment], null)[0] ?? null);

  // Each picker remembers the environment it was opened for. When the page moves to another
  // environment (a switch, or the current one disconnecting and falling back to another), the
  // picker closes instead of silently retargeting its next write. Resetting during render keeps
  // this in step with `activeEnvironmentId` without a state-sync effect.
  const [modelPickerEnvId, setModelPickerEnvId] = useState<EnvironmentId | null>(null);
  const [supervisionModelPickerEnvId, setSupervisionModelPickerEnvId] =
    useState<EnvironmentId | null>(null);
  const [activityPickerEnvId, setActivityPickerEnvId] = useState<EnvironmentId | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState<{
    readonly environmentId: EnvironmentId;
    readonly text: string;
  } | null>(null);
  if (modelPickerEnvId !== null && modelPickerEnvId !== activeEnvironmentId) {
    setModelPickerEnvId(null);
  }
  if (supervisionModelPickerEnvId !== null && supervisionModelPickerEnvId !== activeEnvironmentId) {
    setSupervisionModelPickerEnvId(null);
  }
  if (activityPickerEnvId !== null && activityPickerEnvId !== activeEnvironmentId) {
    setActivityPickerEnvId(null);
  }
  const inFlightEnvironments = useRef<Set<EnvironmentId>>(new Set());
  const queuedPatches = useRef<Map<EnvironmentId, ServerSettingsPatch>>(new Map());
  const writeSettings = useSettingsWriter();
  // Switch toggles paint immediately instead of flickering back while the write is in flight.
  // `writeToTarget` already serializes and merges concurrent writes per environment.
  const [optimisticPatch, setOptimisticPatch] = useState<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  } | null>(null);

  /** Returns true when this patch was actually started or queued for a write. */
  const writeToTarget = (target: SettingsTarget | null, patch: ServerSettingsPatch): boolean => {
    if (target === null) return false;
    const environmentId = target.environmentId;
    if (inFlightEnvironments.current.has(environmentId)) {
      const queued = queuedPatches.current.get(environmentId);
      queuedPatches.current.set(environmentId, { ...queued, ...patch });
      return true;
    }
    if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) return false;
    const scoped = resolveMobileSettingsTargets([target], null);
    const writes = planMobileScopedSettingsPatch(scoped, false, patch);
    if (writes.length === 0) return false;
    inFlightEnvironments.current.add(environmentId);
    void writeSettings(scoped, writes).finally(() => {
      inFlightEnvironments.current.delete(environmentId);
      const queued = queuedPatches.current.get(environmentId);
      queuedPatches.current.delete(environmentId);
      if (queued !== undefined && writeToTarget(target, queued)) return;
      // The queue drained (or the queued patch could no longer be written). Roll the override
      // back whether the write succeeded, failed, or was dropped by the server.
      setOptimisticPatch((current) =>
        current !== null && current.environmentId === environmentId ? null : current,
      );
    });
    return true;
  };

  const selectEnvironment = (environmentId: EnvironmentId) => {
    if (instructionsDraft !== null) {
      const target = availableTargets.find(
        (entry) => entry.environmentId === instructionsDraft.environmentId,
      );
      if (
        target !== undefined &&
        instructionsDraft.text !== target.serverConfig.settings.botCustomInstructions
      ) {
        writeToTarget(target, { botCustomInstructions: instructionsDraft.text });
      }
      setInstructionsDraft(null);
    }
    setManualSelection({ forRouteEnvironmentId: routeEnvironmentId, environmentId });
    setModelPickerEnvId(null);
    setSupervisionModelPickerEnvId(null);
    setActivityPickerEnvId(null);
  };

  const canWriteSettings =
    activeEnvironment !== null && writableEnvironments.has(activeEnvironment.environmentId);
  // A pending write must not flip fields between editable and read-only: on Android that makes
  // ScrollView jump to the first text field. Writes are serialized inside `writeToTarget`.
  const disabled = !canWriteSettings;
  const managed = (...keys: string[]) =>
    scopedTarget === null ? undefined : managedSettingReason([scopedTarget], keys, m);
  const managedSubtitle = (key: string, subtitle: string) => {
    const reason = managed(key);
    return reason === undefined ? subtitle : gt`${{ subtitle }} · ${{ reason }}`;
  };
  const disabledFor = (key: string) => disabled || managed(key) !== undefined;

  // Drop an override when the page switches environments. An override for the environment on
  // screen is cleared by the write queue itself, so a rapid toggle never flickers back to an older
  // value while the next patch is still waiting.
  if (optimisticPatch !== null && optimisticPatch.environmentId !== activeEnvironmentId) {
    setOptimisticPatch(null);
  }
  const optimisticValue = <K extends keyof ServerSettings>(key: K, value: ServerSettings[K]) => {
    if (
      optimisticPatch === null ||
      optimisticPatch.environmentId !== activeEnvironmentId ||
      !(key in optimisticPatch.patch)
    ) {
      return value;
    }
    return (
      ((optimisticPatch.patch as Record<string, unknown>)[key as string] as
        | ServerSettings[K]
        | undefined) ?? value
    );
  };
  const writeOptimistic = (patch: ServerSettingsPatch) => {
    if (activeEnvironment === null || activeEnvironmentId === null) return;
    // Only paint an override when the write will actually start or queue; a skipped write must
    // show the server value instead of a value that can never arrive.
    if (!writeToTarget(activeEnvironment, patch)) return;
    setOptimisticPatch((current) => ({
      environmentId: activeEnvironmentId,
      patch:
        current !== null && current.environmentId === activeEnvironmentId
          ? { ...current.patch, ...patch }
          : patch,
    }));
  };

  const displayBotName = effectiveBotName(scopedTarget?.settings.botName);
  const currentModel = scopedTarget?.settings.botModelSelection ?? null;
  const referenceServerConfig = useEnvironmentServerConfig(activeEnvironmentId);
  const modelOptions = referenceServerConfig
    ? buildModelOptions(referenceServerConfig, currentModel, undefined, null)
    : [];
  const currentModelLabel =
    currentModel === null
      ? gt`Automatic`
      : (() => {
          const match = modelOptions.find((option) =>
            sameModelSelection(option.selection, currentModel),
          );
          return match ? `${match.label} · ${match.providerLabel}` : currentModel.model;
        })();
  const currentLaneModel = scopedTarget?.settings.botLaneModelSelection ?? null;
  const laneModelOptions =
    referenceServerConfig && currentLaneModel !== null
      ? buildModelOptions(referenceServerConfig, currentLaneModel, undefined, null)
      : modelOptions;
  const currentLaneModelLabel =
    currentLaneModel === null
      ? gt`Same as Bot`
      : (() => {
          const match = laneModelOptions.find((option) =>
            sameModelSelection(option.selection, currentLaneModel),
          );
          return match ? `${match.label} · ${match.providerLabel}` : currentLaneModel.model;
        })();
  const savedInstructions = optimisticValue(
    "botCustomInstructions",
    scopedTarget?.settings.botCustomInstructions ?? "",
  );
  const activeInstructionsDraft =
    instructionsDraft !== null && instructionsDraft.environmentId === activeEnvironmentId
      ? instructionsDraft
      : null;
  const instructionsValue = activeInstructionsDraft?.text ?? savedInstructions;
  const instructionsDirty =
    activeInstructionsDraft !== null && activeInstructionsDraft.text !== savedInstructions;
  const flushInstructionDraft = useEffectEvent(() => {
    const draft = instructionsDraft;
    if (draft === null) return;
    const target = availableTargets.find((entry) => entry.environmentId === draft.environmentId);
    if (target === undefined) return;
    if (draft.text !== target.serverConfig.settings.botCustomInstructions) {
      writeToTarget(target, { botCustomInstructions: draft.text });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent instructions edit when the page unmounts or switches environments
  useEffect(
    () => () => {
      if (activeEnvironmentId !== null) flushInstructionDraft();
    },
    [activeEnvironmentId],
  );
  const saveInstructions = () => {
    if (activeEnvironment === null || activeInstructionsDraft === null || !instructionsDirty) {
      return;
    }
    writeOptimistic({ botCustomInstructions: activeInstructionsDraft.text });
    setInstructionsDraft(null);
  };

  const environmentMenu: AppBarMenu | null =
    availableTargets.length > 1 && activeEnvironment !== null
      ? {
          title: gt`Environments`,
          icon: "server.rack",
          items: availableTargets.map((entry) => ({
            id: entry.environmentId,
            title: entry.label,
            subtitle: effectiveBotName(entry.serverConfig.settings.botName),
            selected: entry.environmentId === activeEnvironment.environmentId,
            onPress: () => selectEnvironment(entry.environmentId),
          })),
        }
      : null;

  return (
    <SettingsScreen
      title={displayBotName}
      subtitle={activeEnvironment?.label ?? null}
      menus={environmentMenu === null ? undefined : [environmentMenu]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {scopedTarget === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Connect an environment first.`}
          </Text>
        ) : (
          <>
            <SettingsSection title={gt`Bot`} footer={managed("botEnabled")}>
              <SettingsSwitchRow
                icon={botSymbolName(scopedTarget.settings.botIcon)}
                label={gt`Enable Bot`}
                subtitle={managedSubtitle(
                  "botEnabled",
                  gt`Turn Bot on for this environment to coordinate threads and deliveries.`,
                )}
                value={optimisticValue("botEnabled", scopedTarget.settings.botEnabled)}
                disabled={disabledFor("botEnabled")}
                onValueChange={(value) => writeOptimistic({ botEnabled: value })}
              />
            </SettingsSection>
            {optimisticValue("botEnabled", scopedTarget.settings.botEnabled) !== true ? null : (
              <>
                <SettingsSection title={gt`Identity`} footer={managed("botName", "botIcon")}>
                  <View className="gap-3 p-4">
                    <View className="gap-1.5">
                      <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Name`}</Text>
                      <BotNameField
                        key={scopedTarget.environment.environmentId}
                        value={scopedTarget.settings.botName}
                        disabled={disabledFor("botName")}
                        onChange={(botName) => writeToTarget(scopedTarget.environment, { botName })}
                      />
                    </View>
                    <View className="gap-2 pt-1">
                      <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Icon`}</Text>
                      {/* Explicit 3x3 rows: flex-wrap lets Android Yoga stretch the first row and
                      clip the rest inside this card. */}
                      <View className="gap-2">
                        {BOT_ICON_ROWS.map((row) => (
                          <View key={row[0]} className="flex-row gap-2">
                            {row.map((iconId) => {
                              const selected = scopedTarget.settings.botIcon === iconId;
                              const label = m(BOT_ICON_LABELS[iconId]);
                              return (
                                <Pressable
                                  key={iconId}
                                  accessibilityRole="button"
                                  accessibilityLabel={label}
                                  accessibilityState={{
                                    selected,
                                    disabled: disabledFor("botIcon"),
                                  }}
                                  disabled={disabledFor("botIcon")}
                                  onPress={() =>
                                    writeToTarget(scopedTarget.environment, { botIcon: iconId })
                                  }
                                  className={cn(
                                    "flex-1 items-center justify-center gap-1.5 rounded-2xl border px-2 py-2.5",
                                    selected
                                      ? "border-primary bg-primary/10"
                                      : "border-border-subtle bg-surface",
                                    disabledFor("botIcon") && "opacity-50",
                                  )}
                                >
                                  <BotPetIcon
                                    icon={iconId}
                                    size={20}
                                    color={
                                      selected
                                        ? themeVariables["--color-primary"]
                                        : themeVariables["--color-icon"]
                                    }
                                  />
                                  <Text
                                    numberOfLines={1}
                                    className={cn(
                                      "text-xs",
                                      selected
                                        ? "font-t3-semibold text-primary"
                                        : "text-foreground-muted",
                                    )}
                                  >
                                    {label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        ))}
                      </View>
                    </View>
                  </View>
                </SettingsSection>

                <SettingsSection title={gt`Model`} footer={managed("botModelSelection")}>
                  <ListRow
                    leading={
                      <BotPetIcon
                        icon={scopedTarget.settings.botIcon}
                        size={20}
                        color={themeVariables["--color-icon"]}
                      />
                    }
                    label={gt`Model`}
                    description={currentModelLabel}
                    disabled={disabledFor("botModelSelection")}
                    onPress={() => setModelPickerEnvId(scopedTarget.environment.environmentId)}
                  />
                </SettingsSection>

                <SettingsSection
                  title={gt`Supervision`}
                  footer={managed("botGlobalSupervision", "botLaneModelSelection")}
                >
                  <ListRow
                    icon="exclamationmark.shield"
                    label={gt`Supervision model`}
                    description={currentLaneModelLabel}
                    disabled={disabledFor("botLaneModelSelection")}
                    onPress={() =>
                      setSupervisionModelPickerEnvId(scopedTarget.environment.environmentId)
                    }
                  />
                  <ListChoiceRow
                    label={gt`Supervise all active threads`}
                    description={gt`Automatically supervise all active top-level threads unless paused per thread.`}
                    selected={scopedTarget.settings.botGlobalSupervision === true}
                    disabled={disabledFor("botGlobalSupervision")}
                    onPress={() =>
                      writeToTarget(scopedTarget.environment, { botGlobalSupervision: true })
                    }
                  />
                  <ListChoiceRow
                    label={gt`Only threads I @-mention`}
                    description={gt`Only supervise threads where you @-mention this assistant or resume supervision manually.`}
                    selected={scopedTarget.settings.botGlobalSupervision === false}
                    separated
                    disabled={disabledFor("botGlobalSupervision")}
                    onPress={() =>
                      writeToTarget(scopedTarget.environment, { botGlobalSupervision: false })
                    }
                  />
                </SettingsSection>

                <SettingsSection title={gt`Automation`}>
                  <SettingsSwitchRow
                    icon="wrench.and.screwdriver"
                    label={gt`Automatically fix issues before reporting`}
                    subtitle={managedSubtitle(
                      "botAutoRemediate",
                      gt`Wake coding threads to fix failing checks or review feedback before reporting back.`,
                    )}
                    value={optimisticValue(
                      "botAutoRemediate",
                      scopedTarget.settings.botAutoRemediate,
                    )}
                    disabled={disabledFor("botAutoRemediate")}
                    onValueChange={(value) => writeOptimistic({ botAutoRemediate: value })}
                  />
                </SettingsSection>

                <SettingsSection
                  title={gt`Custom instructions`}
                  footer={managed("botCustomInstructions")}
                >
                  <View className="gap-3 p-4">
                    <BotCustomInstructionsField
                      value={instructionsValue}
                      disabled={disabledFor("botCustomInstructions")}
                      onChange={(text) =>
                        setInstructionsDraft({
                          environmentId: scopedTarget.environment.environmentId,
                          text,
                        })
                      }
                    />
                    {instructionsDirty ? (
                      <View className="flex-row justify-end gap-2">
                        <Button
                          label={gt`Discard`}
                          size="inline"
                          tone="secondary"
                          disabled={disabledFor("botCustomInstructions")}
                          onPress={() => setInstructionsDraft(null)}
                        />
                        <Button
                          label={gt`Save`}
                          size="inline"
                          tone="primary"
                          disabled={disabledFor("botCustomInstructions")}
                          onPress={saveInstructions}
                        />
                      </View>
                    ) : null}
                  </View>
                </SettingsSection>

                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: advancedOpen }}
                  onPress={() => setAdvancedOpen((value) => !value)}
                  className="min-h-11 flex-row items-center justify-between px-2 active:opacity-70"
                >
                  <Text className="text-xs font-t3-semibold text-foreground-muted">{gt`Advanced`}</Text>
                  <Text className="text-xs text-foreground-muted">
                    {advancedOpen ? gt`Hide` : gt`Show`}
                  </Text>
                </Pressable>

                {advancedOpen ? (
                  <>
                    <SettingsSection title={gt`Automation`}>
                      <SettingsSwitchRow
                        icon="exclamationmark.shield"
                        label={gt`Semantic stall inspection`}
                        subtitle={managedSubtitle(
                          "botWatchdogSemanticInspection",
                          gt`Occasionally ask a lightweight text model whether a watched thread that stopped advancing is semantically stuck.`,
                        )}
                        value={optimisticValue(
                          "botWatchdogSemanticInspection",
                          scopedTarget.settings.botWatchdogSemanticInspection,
                        )}
                        disabled={disabledFor("botWatchdogSemanticInspection")}
                        onValueChange={(value) =>
                          writeOptimistic({ botWatchdogSemanticInspection: value })
                        }
                      />
                      <SettingsSwitchRow
                        icon="magnifyingglass"
                        label={gt`Pre-triage newly assigned issues`}
                        subtitle={managedSubtitle(
                          "botAutoTriageNewIssues",
                          gt`Record a watermark when enabled and never replay existing issues. Only newly opened or newly assigned requirements get a read-only three-line pre-triage card in the Router inbox. It never edits code or posts tracker comments.`,
                        )}
                        value={optimisticValue(
                          "botAutoTriageNewIssues",
                          scopedTarget.settings.botAutoTriageNewIssues,
                        )}
                        disabled={disabledFor("botAutoTriageNewIssues")}
                        onValueChange={(value) =>
                          writeOptimistic({ botAutoTriageNewIssues: value })
                        }
                      />
                    </SettingsSection>

                    <SettingsSection
                      title={gt`Subagent & background history`}
                      footer={managed("botActivityWindow")}
                    >
                      <ListRow
                        icon="clock"
                        label={gt`History window`}
                        description={m(
                          BOT_ACTIVITY_WINDOW_LABELS[scopedTarget.settings.botActivityWindow],
                        )}
                        disabled={disabledFor("botActivityWindow")}
                        onPress={() =>
                          setActivityPickerEnvId(scopedTarget.environment.environmentId)
                        }
                      />
                    </SettingsSection>

                    <BotWechatBindingSection
                      key={scopedTarget.environment.environmentId}
                      environmentId={scopedTarget.environment.environmentId}
                      botName={displayBotName}
                      botThreadId={scopedTarget.settings.botThreadId}
                      wechatEnabled={scopedTarget.settings.botWechatEnabled}
                      switchDisabled={disabledFor("botWechatEnabled")}
                      onEnabledChange={(botWechatEnabled) =>
                        writeToTarget(scopedTarget.environment, { botWechatEnabled })
                      }
                    />
                  </>
                ) : null}
              </>
            )}
          </>
        )}
      </ScrollView>
      {modelPickerEnvId !== null &&
      modelPickerEnvId === activeEnvironmentId &&
      activeEnvironment !== null &&
      referenceServerConfig !== null ? (
        <BotModelPickerSheet
          serverConfig={referenceServerConfig}
          selectedModel={currentModel}
          onSelect={(botModelSelection) => writeToTarget(activeEnvironment, { botModelSelection })}
          onClose={() => setModelPickerEnvId(null)}
        />
      ) : null}
      {supervisionModelPickerEnvId !== null &&
      supervisionModelPickerEnvId === activeEnvironmentId &&
      activeEnvironment !== null &&
      referenceServerConfig !== null ? (
        <BotModelPickerSheet
          serverConfig={referenceServerConfig}
          selectedModel={currentLaneModel}
          autoLabel={gt`Same as Bot`}
          autoSubtitle={gt`Use the model selected for Bot`}
          onSelect={(botLaneModelSelection) =>
            writeToTarget(activeEnvironment, { botLaneModelSelection })
          }
          onClose={() => setSupervisionModelPickerEnvId(null)}
        />
      ) : null}
      {activityPickerEnvId !== null &&
      activityPickerEnvId === activeEnvironmentId &&
      scopedTarget !== null ? (
        <Sheet
          title={gt`Subagent & background history`}
          onClose={() => setActivityPickerEnvId(null)}
        >
          <View className="px-5 pb-6 pt-2">
            {BOT_ACTIVITY_WINDOWS.map((window, index) => (
              <SelectionRow
                key={window}
                title={m(BOT_ACTIVITY_WINDOW_LABELS[window])}
                selected={scopedTarget.settings.botActivityWindow === window}
                isFirst={index === 0}
                isLast={index === BOT_ACTIVITY_WINDOWS.length - 1}
                onPress={() => {
                  writeToTarget(activeEnvironment, { botActivityWindow: window });
                  setActivityPickerEnvId(null);
                }}
              />
            ))}
          </View>
        </Sheet>
      ) : null}
    </SettingsScreen>
  );
}
