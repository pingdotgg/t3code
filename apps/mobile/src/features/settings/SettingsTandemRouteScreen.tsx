import {
  clickFinderStatusLabel,
  tandemCursorColorLabel,
  tandemCursorStyleLabel,
} from "@t3tools/client-runtime/contract-labels";
import { hasTandemBoard } from "@t3tools/client-runtime/tandem-board";
import {
  formatTandemModelSelection,
  hasTandemLiveSession,
  hasTandemPill,
  isTandemEnabled,
  tandemActorModelOptions,
  tandemPlannerModelOptions,
  TANDEM_STREAM_FPS_OPTIONS,
  tandemVoiceModePatch,
  tandemVoiceProviderDescription,
  tandemVoiceProviderOptions,
  type TandemModelChoice,
  tandemLiveSessionOnWindows,
} from "@t3tools/client-runtime/tandem-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  TANDEM_CURSOR_PRESETS,
  TANDEM_CURSOR_STYLES,
  TANDEM_MEMORY_DEFAULT,
} from "@t3tools/contracts/desktopControl";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput, PLAIN_INPUT_CLASS_NAME } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { clickFinderStatus } from "../../state/clickFinderStatus";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { tandemVoiceAvailability } from "../../state/tandemVoice";
import { useEnvironmentsWithScope } from "../../state/session";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { TandemBoardSection } from "./components/TandemBoardSection";
import { TandemHearingModelRow } from "./components/TandemHearingModelRow";
import { TandemOpenTasksSection } from "./components/TandemOpenTasksSection";
import { TandemVoiceRows } from "./components/TandemVoiceRows";
import { TandemUsageDataSection } from "./components/TandemUsageDataSection";
import { TandemReportSection } from "./ProblemReportsSections";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { managedSettingReason, resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

/** Tandem's settings for every selected Mac that has it on. */
export function SettingsTandemRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const environmentMenu = useSettingsEnvironmentMenu({ projects: false });
  const serverConfigs = useServerConfigs();
  const macs = selectedTargets.flatMap((target) => {
    const config = serverConfigs.get(target.environmentId);
    return config && isTandemEnabled(config) ? [{ target, config }] : [];
  });
  const writable = useEnvironmentsWithScope(
    macs.map((mac) => mac.target),
    AuthSettingsWriteScope,
  );
  return (
    <SettingsScreen title={gt`Tandem`} menus={[environmentMenu]}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {macs.length === 0 ? (
          <EmptyState
            variant="plain"
            title={gt`Tandem is off`}
            detail={gt`Turn on Tandem in Settings → Labs.`}
          />
        ) : (
          macs.map(({ target, config }) => (
            <TandemMacSettings
              key={target.environmentId}
              mac={target}
              config={config}
              named={macs.length > 1}
              writable={writable.has(target.environmentId)}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function TandemMacSettings({
  mac,
  config,
  named,
  writable,
}: {
  readonly mac: SettingsTarget;
  /** With providers, which the model pickers list; `mac.serverConfig` leaves them out. */
  readonly config: ServerConfig;
  readonly named: boolean;
  readonly writable: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const write = useSettingsWriter();
  const settings = config.settings;
  const targets = resolveMobileSettingsTargets([mac], null);
  const save = async (patch: ServerSettingsPatch) => {
    await write(targets, () => [{ environmentId: mac.environmentId, patch }]);
  };
  const locked = (...keys: string[]) =>
    !writable || managedSettingReason(targets, keys, m) !== undefined;
  const footer = (description: string | null, ...keys: string[]) =>
    [description, managedSettingReason(targets, keys, m)].filter(Boolean).join(" ") || undefined;
  const title = (section: string) =>
    named ? gt`${{ environment: mac.label }}: ${{ section }}` : section;
  const voiceRow = (setting: "desktopControlCarefulVoice" | "desktopControlRealtimeVoice") => ({
    value: settings[setting],
    disabled: locked("desktopControlCarefulVoice", "desktopControlRealtimeVoice"),
    onValueChange: (value: boolean) => void save(tandemVoiceModePatch(setting, value)),
  });
  const availability = useEnvironmentQuery(
    tandemVoiceAvailability({ environmentId: mac.environmentId, input: {} }),
  ).data;
  const voices = tandemVoiceProviderOptions(availability, m);
  const finder = useEnvironmentQuery(
    clickFinderStatus({ environmentId: mac.environmentId, input: {} }),
  ).data;
  const keySaved =
    typeof settings.desktopControlClickFinderKey !== "string" ||
    settings.desktopControlClickFinderKey !== "";
  const fpsLabel = (fps: number) => (fps === 0 ? gt`Off` : gt`${{ fps }} fps`);
  const colorLabel = (color: string) => {
    const preset = TANDEM_CURSOR_PRESETS.find((entry) => entry.hex === color.toLowerCase());
    return preset ? tandemCursorColorLabel(preset.name, m) : color;
  };

  const pill = hasTandemPill(config);

  return (
    <View className="gap-6">
      {pill ? (
        <>
          <SettingsSection
            title={title(gt`Cursor`)}
            footer={footer(
              gt`How the agent's cursor looks while it uses this Mac.`,
              "tandemCursorStyle",
              "tandemCursorColor",
            )}
          >
            <SettingsSelectRow
              label={gt`Cursor style`}
              value={tandemCursorStyleLabel(settings.tandemCursorStyle, m)}
              actions={
                locked("tandemCursorStyle")
                  ? []
                  : TANDEM_CURSOR_STYLES.map((style) => ({
                      id: style,
                      title: tandemCursorStyleLabel(style, m),
                      state: style === settings.tandemCursorStyle ? "on" : "off",
                    }))
              }
              onSelect={(id) => {
                const style = TANDEM_CURSOR_STYLES.find((candidate) => candidate === id);
                if (style !== undefined) void save({ tandemCursorStyle: style });
              }}
            />
            <SettingsSelectRow
              borderTop
              label={gt`Cursor color`}
              value={colorLabel(settings.tandemCursorColor)}
              valueIcon={
                <View
                  className="size-4 rounded-full"
                  style={{ backgroundColor: settings.tandemCursorColor }}
                />
              }
              actions={
                locked("tandemCursorColor")
                  ? []
                  : TANDEM_CURSOR_PRESETS.map((preset) => ({
                      id: preset.hex,
                      title: tandemCursorColorLabel(preset.name, m),
                      state: preset.hex === settings.tandemCursorColor.toLowerCase() ? "on" : "off",
                    }))
              }
              onSelect={(hex) => void save({ tandemCursorColor: hex })}
            />
          </SettingsSection>
        </>
      ) : null}
      <SettingsSection
        title={title(gt`Voice`)}
        footer={footer(
          tandemVoiceProviderDescription(voices, m),
          "desktopControlVoiceProvider",
          "tandemVoiceEngine",
          "desktopControlCarefulVoice",
          "desktopControlRealtimeVoice",
          "tandemLiveSession",
        )}
      >
        <TandemVoiceRows
          environmentId={mac.environmentId}
          os={config.environment.platform.os}
          settings={settings}
          availability={availability}
          locked={locked}
          save={save}
        />
        {pill ? (
          <>
            <SettingsSwitchRow
              icon="mic"
              label={gt`Wait for finished sentences`}
              subtitle={gt`The pill sends only finished sentences, after you pause.`}
              {...voiceRow("desktopControlCarefulVoice")}
            />
            <SettingsSwitchRow
              icon="mic"
              label={gt`Real-time voice (experimental)`}
              subtitle={gt`Tandem starts on your words while you speak. Sends wait until you finish.`}
              {...voiceRow("desktopControlRealtimeVoice")}
            />
          </>
        ) : null}
        {hasTandemLiveSession(config) ? (
          <SettingsSwitchRow
            icon="mic"
            label={gt`Live session (experimental)`}
            subtitle={
              pill
                ? gt`Tandem works while you talk, takes corrections and runs several things at once. What you say goes to a fast model on a subscription you're signed in to. On your Mac, press Control twice to start or stop listening, or tap Control and then hold it to talk.`
                : m(tandemLiveSessionOnWindows())
            }
            value={settings.tandemLiveSession}
            disabled={locked("tandemLiveSession")}
            onValueChange={(value) => void save({ tandemLiveSession: value })}
          />
        ) : null}
        {!pill && hasTandemLiveSession(config) && settings.tandemLiveSession ? (
          <TandemHearingModelRow environmentId={mac.environmentId} writable={writable} />
        ) : null}
      </SettingsSection>
      {hasTandemBoard(config) ? (
        <TandemBoardSection
          environmentId={mac.environmentId}
          title={title(gt`Tandem live session`)}
        />
      ) : null}
      <SettingsSection
        title={title(gt`Answers & memory`)}
        footer={footer(null, "tandemAnswerOnScreen", "tandemMemoryEnabled", "tandemMemory")}
      >
        <SettingsSwitchRow
          icon="text.bubble"
          label={gt`Answers on screen`}
          subtitle={gt`Answers about something on your screen are written right beside it.`}
          value={settings.tandemAnswerOnScreen}
          disabled={locked("tandemAnswerOnScreen")}
          onValueChange={(value) => void save({ tandemAnswerOnScreen: value })}
        />
        <SettingsSwitchRow
          icon="doc.text"
          label={gt`Tandem memory`}
          subtitle={gt`Agents read a short note about this Mac, and add to it as they learn.`}
          value={settings.tandemMemoryEnabled}
          disabled={locked("tandemMemoryEnabled")}
          onValueChange={(value) => void save({ tandemMemoryEnabled: value })}
        />
        {settings.tandemMemoryEnabled ? (
          <View className="gap-2 border-t border-border-subtle px-4 py-3">
            <Text textRole="body" className="text-foreground">
              {gt`What Tandem remembers`}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`One entry per line, as "- key: fact". Agents replace an entry by its key. Keep passwords and personal details out.`}
            </Text>
            <DraftTextInput
              accessibilityLabel={gt`What Tandem remembers`}
              saved={settings.tandemMemory}
              disabled={locked("tandemMemory")}
              multiline
              onCommit={(tandemMemory) => save({ tandemMemory })}
            />
            {settings.tandemMemory === TANDEM_MEMORY_DEFAULT ? null : (
              <Button
                label={gt`Reset to default`}
                tone="secondary"
                disabled={locked("tandemMemory")}
                onPress={() => void save({ tandemMemory: TANDEM_MEMORY_DEFAULT })}
              />
            )}
          </View>
        ) : null}
      </SettingsSection>
      <SettingsSection title={title(gt`Tools`)} footer={footer(null, "tandemExtendedToolsEnabled")}>
        <SettingsSwitchRow
          icon="desktopcomputer"
          label={gt`Extended tools`}
          subtitle={gt`Agents read the screen as text and arrange windows and browser tabs by name.`}
          value={settings.tandemExtendedToolsEnabled}
          disabled={locked("tandemExtendedToolsEnabled")}
          onValueChange={(value) => void save({ tandemExtendedToolsEnabled: value })}
        />
      </SettingsSection>
      <SettingsSection
        title={title(gt`Task ledger`)}
        footer={footer(
          gt`Tandem keeps a task list that survives across conversations and hears when the threads it dispatched finish. Pill replies stay under 100 characters, and longer answers open in a scrollable reader card.`,
          "tandemTaskLedgerEnabled",
        )}
      >
        <SettingsSwitchRow
          icon="checkmark.circle"
          label={gt`Task ledger & reader card (experimental)`}
          value={settings.tandemTaskLedgerEnabled}
          disabled={locked("tandemTaskLedgerEnabled")}
          onValueChange={(value) => void save({ tandemTaskLedgerEnabled: value })}
        />
      </SettingsSection>
      {settings.tandemTaskLedgerEnabled ? (
        <TandemOpenTasksSection
          key={mac.environmentId}
          environmentId={mac.environmentId}
          title={title(gt`Open tasks`)}
        />
      ) : null}
      <SettingsSection
        title={title(gt`Routines and capture`)}
        footer={footer(null, "tandemRoutinesEnabled")}
      >
        <SettingsSwitchRow
          icon="doc.text"
          label={gt`Routines and screen capture`}
          subtitle={gt`Agents replay named routines and save screenshots or clips as files.`}
          value={settings.tandemRoutinesEnabled}
          disabled={locked("tandemRoutinesEnabled")}
          onValueChange={(value) => void save({ tandemRoutinesEnabled: value })}
        />
      </SettingsSection>
      <SettingsSection
        title={title(gt`Models`)}
        footer={footer(
          gt`The actor model finds things on screen and clicks and types for your agents, and screenshots also go to its provider. The planner model handles requests from the Tandem pill.`,
          "desktopControlActorModelSelection",
          "desktopControlPlannerModelSelection",
        )}
      >
        <ModelRow
          label={gt`Actor model`}
          emptyLabel={gt`Off`}
          value={formatTandemModelSelection(config, settings.desktopControlActorModelSelection)}
          selected={settings.desktopControlActorModelSelection}
          choices={tandemActorModelOptions(config)}
          disabled={locked("desktopControlActorModelSelection")}
          onSelect={(selection) => void save({ desktopControlActorModelSelection: selection })}
        />
        <ModelRow
          borderTop
          label={gt`Planner model`}
          emptyLabel={gt`Default`}
          value={formatTandemModelSelection(config, settings.desktopControlPlannerModelSelection)}
          selected={settings.desktopControlPlannerModelSelection}
          choices={tandemPlannerModelOptions(config)}
          disabled={locked("desktopControlPlannerModelSelection")}
          onSelect={(selection) => void save({ desktopControlPlannerModelSelection: selection })}
        />
      </SettingsSection>
      <SettingsSection
        title={title(gt`Click finder`)}
        footer={footer(
          gt`A server that finds things on screen from a description. Without a URL it goes through your signed-in TruSphere account, where clicks take turns when several people click at once. The key is kept in this Mac's secret store.`,
          "desktopControlClickFinderViaTruSphere",
          "desktopControlClickFinderUrl",
          "desktopControlClickFinderKey",
        )}
      >
        <SettingsSwitchRow
          icon="cursorarrow.click"
          label={gt`Use TruSphere click finder`}
          subtitle={finder === null ? undefined : clickFinderStatusLabel(finder, m)}
          value={settings.desktopControlClickFinderViaTruSphere}
          disabled={locked("desktopControlClickFinderViaTruSphere")}
          onValueChange={(value) => void save({ desktopControlClickFinderViaTruSphere: value })}
        />
        <View className="gap-1 border-t border-border-subtle px-4 py-3">
          <Text textRole="body" className="text-foreground">
            {gt`Click finder URL`}
          </Text>
          <DraftTextInput
            accessibilityLabel={gt`Click finder URL`}
            placeholder="http://host:8091"
            saved={settings.desktopControlClickFinderUrl}
            disabled={locked("desktopControlClickFinderUrl")}
            keyboardType="url"
            onCommit={(url) => save({ desktopControlClickFinderUrl: url.trim() })}
          />
        </View>
        <View className="gap-1 border-t border-border-subtle px-4 py-3">
          <Text textRole="body" className="text-foreground">
            {gt`Click finder key`}
          </Text>
          <DraftTextInput
            accessibilityLabel={gt`Click finder key`}
            placeholder={keySaved ? gt`Saved. Type to replace it.` : undefined}
            saved=""
            disabled={locked("desktopControlClickFinderKey")}
            secureTextEntry
            onCommit={(key) => save({ desktopControlClickFinderKey: key })}
          />
          {keySaved ? (
            <Button
              label={gt`Clear click finder key`}
              tone="secondary"
              disabled={locked("desktopControlClickFinderKey")}
              onPress={() => void save({ desktopControlClickFinderKey: "" })}
            />
          ) : null}
        </View>
      </SettingsSection>
      <SettingsSection
        title={title(gt`Screen stream`)}
        footer={footer(
          gt`While the pill's mic is on, the changed parts of the active display go to the click finder, so clicks don't wait for an upload. It keeps the last 10 in memory only and erases them when the mic goes off. Only used with a click finder URL, never through TruSphere.`,
          "desktopControlStreamFps",
        )}
      >
        <SettingsSelectRow
          label={gt`Listening screen stream`}
          value={fpsLabel(settings.desktopControlStreamFps)}
          actions={
            locked("desktopControlStreamFps")
              ? []
              : TANDEM_STREAM_FPS_OPTIONS.map((fps) => ({
                  id: String(fps),
                  title: fpsLabel(fps),
                  state: fps === settings.desktopControlStreamFps ? "on" : "off",
                }))
          }
          onSelect={(id) => {
            const fps = TANDEM_STREAM_FPS_OPTIONS.find((option) => String(option) === id);
            if (fps !== undefined) void save({ desktopControlStreamFps: fps });
          }}
        />
      </SettingsSection>
      <TandemReportSection environment={mac} title={title(gt`Help`)} />
      <TandemUsageDataSection environment={mac} title={title(gt`Usage data`)} />
    </View>
  );
}

function ModelRow(props: {
  readonly label: string;
  readonly emptyLabel: string;
  readonly value: string | null;
  readonly selected: ModelSelection | null;
  readonly choices: ReadonlyArray<TandemModelChoice>;
  readonly disabled: boolean;
  readonly borderTop?: boolean;
  readonly onSelect: (selection: ModelSelection | null) => void;
}) {
  const isSelected = (choice: TandemModelChoice) =>
    choice.selection.instanceId === props.selected?.instanceId &&
    choice.selection.model === props.selected.model;
  return (
    <SettingsSelectRow
      {...(props.borderTop ? { borderTop: true } : {})}
      label={props.label}
      value={props.value ?? props.emptyLabel}
      actions={
        props.disabled
          ? []
          : [
              {
                id: "none",
                title: props.emptyLabel,
                state: props.selected === null ? "on" : "off",
              },
              ...props.choices.map((choice, index) => ({
                id: String(index),
                title: choice.label,
                state: isSelected(choice) ? ("on" as const) : ("off" as const),
              })),
            ]
      }
      onSelect={(id) => {
        if (id === "none") return props.onSelect(null);
        const choice = props.choices[Number(id)];
        if (choice !== undefined) props.onSelect(choice.selection);
      }}
    />
  );
}

/** Saves what was typed when editing ends; until then the field keeps it over server updates. */
function DraftTextInput(props: {
  readonly accessibilityLabel: string;
  readonly placeholder?: string | undefined;
  readonly saved: string;
  readonly disabled: boolean;
  readonly multiline?: boolean;
  readonly secureTextEntry?: boolean;
  readonly keyboardType?: "url";
  readonly onCommit: (value: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = async () => {
    if (draft === null) return;
    if (draft !== props.saved) await props.onCommit(draft);
    // Typing again while the write was in flight keeps the newer text.
    setDraft((current) => (current === draft ? null : current));
  };
  return (
    <AppTextInput
      accessibilityLabel={props.accessibilityLabel}
      placeholder={props.placeholder}
      value={draft ?? props.saved}
      onChangeText={setDraft}
      onEndEditing={() => void commit()}
      editable={!props.disabled}
      multiline={props.multiline}
      scrollEnabled={!props.multiline}
      textAlignVertical={props.multiline ? "top" : "center"}
      secureTextEntry={props.secureTextEntry}
      keyboardType={props.keyboardType ?? "default"}
      autoCapitalize="none"
      autoComplete="off"
      autoCorrect={false}
      spellCheck={false}
      textContentType="none"
      importantForAutofill="no"
      className={cn(
        PLAIN_INPUT_CLASS_NAME,
        props.multiline && "min-h-24",
        props.disabled && "text-foreground-muted",
      )}
    />
  );
}
