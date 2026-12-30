import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { clickFinderStatusLabel } from "@t3tools/client-runtime/contract-labels";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { hasTandemBoard } from "@t3tools/client-runtime/tandem-board";
import {
  formatTandemModelSelection,
  hasTandemLiveSession,
  hasTandemPill,
  isTandemEnabled,
  parseTandemModelChoiceId,
  type TandemModelChoice,
  tandemActorModelOptions,
  tandemPlannerModelOptions,
  TANDEM_STREAM_FPS_OPTIONS,
  tandemVoiceModePatch,
  tandemLiveSessionOnWindows,
} from "@t3tools/client-runtime/tandem-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { TANDEM_MEMORY_DEFAULT } from "@t3tools/contracts/desktopControl";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { clickFinderStatus } from "../../state/clickFinderStatus.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { tandemVoiceAvailability } from "../../state/tandemVoice.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ActionRow, FieldRow, Note, SettingsPage, ToggleRow, ValueRow } from "./controls.tsx";
import { TandemReportSection } from "./ProblemReportsSections.tsx";
import { TandemUsageDataSection } from "./TandemUsageDataSection.tsx";
import { TandemCursorSections } from "./TandemCursorSections.tsx";
import { TandemBoardSection } from "./TandemBoardSection.tsx";
import { TandemHearingModelRow } from "./TandemHearingModelRow.tsx";
import { TandemOpenTasksSection } from "./TandemOpenTasksSection.tsx";
import { TandemVoiceSection } from "./TandemVoiceSection.tsx";

interface TandemEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}

const updateSettings = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
  runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
    environmentId,
    input: { patch },
  });

/** Every Tandem setting, per connected Mac with Tandem on. The on/off switch stays in Labs. */
export function TandemScreen() {
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const environments: TandemEnvironment[] = [];
  for (const [environmentId, presentation] of presentations) {
    const config = presentation.serverConfig;
    if (presentation.connection.phase !== "connected" || config === null) continue;
    if (!isTandemEnabled(config)) continue;
    environments.push({ environmentId, label: presentation.entry.target.label, config });
  }
  return (
    <SettingsPage>
      {environments.length === 0 ? (
        <Note key="empty">
          {m(msg("Tandem is turned off. You can turn it on in Settings → Labs."))}
        </Note>
      ) : (
        environments.map((environment) => (
          <TandemEnvironmentSections key={environment.environmentId} environment={environment} />
        ))
      )}
    </SettingsPage>
  );
}

function TandemEnvironmentSections(props: { readonly environment: TandemEnvironment }) {
  const { environmentId, label, config } = props.environment;
  const m = useMessages();
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = config.managedPolicy;
  const settings = config.settings;
  // Model choices need the providers, which only the live server config carries.
  const liveConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const managed = (key: keyof ServerSettings) => isManagedSettingPath(policy, key);
  const locked = (key: keyof ServerSettings) => !writable || managed(key);
  const managedText = m(msg`Managed by ${{ organization: policy?.organization }}.`);
  const note = (key: keyof ServerSettings) => (managed(key) ? { description: managedText } : {});
  const save = (patch: ServerSettingsPatch) => void updateSettings(environmentId, patch);

  const voiceRow = (
    key: "desktopControlCarefulVoice" | "desktopControlRealtimeVoice",
    title: string,
  ) => (
    <ToggleRow
      title={title}
      {...note(key)}
      value={settings[key]}
      disabled={locked(key)}
      onChange={(value) => save(tandemVoiceModePatch(key, value))}
    />
  );

  const modelRow = (input: {
    readonly config: ServerConfig;
    readonly key: "desktopControlActorModelSelection" | "desktopControlPlannerModelSelection";
    readonly title: string;
    readonly emptyTitle: string;
    readonly choices: ReadonlyArray<TandemModelChoice>;
  }) => (
    <TandemModelRow
      title={input.title}
      emptyTitle={input.emptyTitle}
      config={input.config}
      choices={input.choices}
      current={settings[input.key]}
      disabled={locked(input.key)}
      onSelect={(selection) => save({ [input.key]: selection })}
    />
  );

  const availability = AsyncResult.getOrElse(
    useAtomValue(tandemVoiceAvailability({ environmentId, input: {} })),
    () => null,
  );

  const keySaved =
    typeof settings.desktopControlClickFinderKey !== "string" ||
    settings.desktopControlClickFinderKey !== "";

  const pill = hasTandemPill(config);
  const liveSessionRow = (
    <ToggleRow
      title={m(msg("Live session (experimental)"))}
      description={
        managed("tandemLiveSession")
          ? managedText
          : pill
            ? m(
                msg(
                  "Tandem works while you talk, takes corrections and runs several things at once. What you say goes to a fast model on a subscription you're signed in to. On your Mac, press Control twice to start or stop listening, or tap Control and then hold it to talk.",
                ),
              )
            : m(tandemLiveSessionOnWindows())
      }
      value={settings.tandemLiveSession}
      disabled={locked("tandemLiveSession")}
      onChange={(value) => save({ tandemLiveSession: value })}
    />
  );

  return (
    <>
      {pill ? (
        <TandemCursorSections
          key="cursor"
          environmentId={environmentId}
          label={label}
          config={config}
          onUpdate={updateSettings}
        />
      ) : null}
      <TandemVoiceSection
        key="voice-provider"
        environmentId={environmentId}
        label={label}
        os={config.environment.platform.os}
        settings={settings}
        availability={availability}
        locked={locked}
        managedText={
          managed("desktopControlVoiceProvider") || managed("tandemVoiceEngine")
            ? managedText
            : null
        }
        save={save}
      />
      {pill ? (
        <GroupedSection
          key="voice"
          title={m(msg`Tandem listening on ${{ machine: label }}`)}
          footer={m(
            msg(
              'When you talk to the pill, it sends only finished sentences, after you pause. It waits longer after "um", "and" or a comma. Press Return or the send button to send right away. Tandem starts on its best guess while you\'re still talking and adjusts as the rest arrives. If it can\'t guess yet, it waits quietly, and asks a short question once you\'ve been quiet for a few seconds.',
            ),
          )}
        >
          {voiceRow("desktopControlCarefulVoice", m(msg("Wait for finished sentences")))}
          {voiceRow("desktopControlRealtimeVoice", m(msg("Real-time voice (experimental)")))}
          {liveSessionRow}
        </GroupedSection>
      ) : hasTandemLiveSession(config) ? (
        <GroupedSection key="live-session" title={m(msg`Tandem on ${{ machine: label }}`)}>
          {liveSessionRow}
          {settings.tandemLiveSession ? (
            <TandemHearingModelRow environmentId={environmentId} writable={writable} />
          ) : null}
        </GroupedSection>
      ) : null}
      {hasTandemBoard(config) ? (
        <TandemBoardSection key="board" environmentId={environmentId} label={label} />
      ) : null}
      <GroupedSection
        key="answers-memory"
        title={m(msg`Tandem answers and memory on ${{ machine: label }}`)}
        footer={m(
          msg(
            "When you ask the pill about something on your screen, the answer is written on a glass card right beside it. Agents using Tandem read a short note about this Mac when they start, and add to it as they learn.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Answers on screen"))}
          {...note("tandemAnswerOnScreen")}
          value={settings.tandemAnswerOnScreen}
          disabled={locked("tandemAnswerOnScreen")}
          onChange={(value) => save({ tandemAnswerOnScreen: value })}
        />
        <ToggleRow
          title={m(msg("Tandem memory"))}
          {...note("tandemMemoryEnabled")}
          value={settings.tandemMemoryEnabled}
          disabled={locked("tandemMemoryEnabled")}
          onChange={(value) => save({ tandemMemoryEnabled: value })}
        />
      </GroupedSection>
      <GroupedSection
        key="task-ledger"
        title={m(msg`Tandem task ledger on ${{ machine: label }}`)}
        footer={m(
          msg(
            "Tandem keeps a task list that survives across conversations and hears when the threads it dispatched finish. Pill replies stay under 100 characters, and longer answers open in a scrollable reader card.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Task ledger & reader card (experimental)"))}
          {...note("tandemTaskLedgerEnabled")}
          value={settings.tandemTaskLedgerEnabled}
          disabled={locked("tandemTaskLedgerEnabled")}
          onChange={(value) => save({ tandemTaskLedgerEnabled: value })}
        />
      </GroupedSection>
      {settings.tandemTaskLedgerEnabled ? (
        <TandemOpenTasksSection
          key={`open-tasks:${environmentId}`}
          environmentId={environmentId}
          label={label}
        />
      ) : null}
      {settings.tandemMemoryEnabled ? (
        <TandemMemorySection
          key="memory"
          label={label}
          saved={settings.tandemMemory}
          disabled={locked("tandemMemory")}
          onSave={(tandemMemory) => save({ tandemMemory })}
        />
      ) : null}
      <GroupedSection
        key="tools"
        title={m(msg`Tandem tools on ${{ machine: label }}`)}
        footer={m(
          msg(
            "Gives agents tools that read the screen as text and work with controls, windows and browser tabs by name, instead of working from screenshots.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Extended tools"))}
          {...note("tandemExtendedToolsEnabled")}
          value={settings.tandemExtendedToolsEnabled}
          disabled={locked("tandemExtendedToolsEnabled")}
          onChange={(value) => save({ tandemExtendedToolsEnabled: value })}
        />
      </GroupedSection>
      <GroupedSection
        key="routines"
        title={m(msg`Tandem routines and capture on ${{ machine: label }}`)}
        footer={m(
          msg(
            "Agents can save and replay named desktop routines, and save screenshots or short screen clips as files.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Routines and screen capture"))}
          {...note("tandemRoutinesEnabled")}
          value={settings.tandemRoutinesEnabled}
          disabled={locked("tandemRoutinesEnabled")}
          onChange={(value) => save({ tandemRoutinesEnabled: value })}
        />
      </GroupedSection>
      {liveConfig === null ? null : (
        <GroupedSection
          key="models"
          title={m(msg`Tandem models on ${{ machine: label }}`)}
          footer={m(
            msg(
              "The actor model is a fast vision model that finds things on screen and clicks and types for your agents. Screenshots also go to its provider. The planner model handles requests from the Tandem pill and decides what to do.",
            ),
          )}
        >
          {modelRow({
            config: liveConfig,
            key: "desktopControlActorModelSelection",
            title: m(msg("Actor model")),
            emptyTitle: m(msg("Off")),
            choices: tandemActorModelOptions(liveConfig),
          })}
          {modelRow({
            config: liveConfig,
            key: "desktopControlPlannerModelSelection",
            title: m(msg("Planner model")),
            emptyTitle: m(msg("Default")),
            choices: tandemPlannerModelOptions(liveConfig),
          })}
        </GroupedSection>
      )}
      <ClickFinderSection
        key="click-finder"
        environmentId={environmentId}
        label={label}
        viaTruSphere={settings.desktopControlClickFinderViaTruSphere}
        viaTruSphereDisabled={locked("desktopControlClickFinderViaTruSphere")}
        savedUrl={settings.desktopControlClickFinderUrl}
        keySaved={keySaved}
        urlDisabled={locked("desktopControlClickFinderUrl")}
        keyDisabled={locked("desktopControlClickFinderKey")}
        onSave={save}
      />
      <StreamSection
        key="stream"
        label={label}
        fps={settings.desktopControlStreamFps}
        disabled={locked("desktopControlStreamFps")}
        onSave={save}
      />
      <TandemReportSection
        key="report"
        environmentId={environmentId}
        label={label}
        config={config}
      />
      <TandemUsageDataSection
        key="usage-data"
        environmentId={environmentId}
        label={label}
        config={config}
      />
    </>
  );
}

function TandemModelRow(props: {
  readonly title: string;
  /** The choice that saves `null`: off or the default model. */
  readonly emptyTitle: string;
  readonly config: ServerConfig;
  readonly choices: ReadonlyArray<TandemModelChoice>;
  readonly current: ModelSelection | null;
  readonly disabled: boolean;
  readonly onSelect: (selection: ModelSelection | null) => void;
}) {
  const { current } = props;
  const value = formatTandemModelSelection(props.config, current) ?? props.emptyTitle;
  return (
    <ValueRow
      label={props.title}
      value={value}
      chevron="menu"
      disabled={props.disabled}
      menu={
        <MenuOverlay
          accessibilityTitle={`${props.title}, ${value}`}
          items={[
            { id: "", title: props.emptyTitle, group: "", on: current === null },
            ...props.choices.map((choice) => ({
              id: choice.id,
              title: choice.label,
              group: "",
              on:
                current?.instanceId === choice.selection.instanceId &&
                current.model === choice.selection.model,
            })),
          ]}
          onSelect={(id) => props.onSelect(parseTandemModelChoiceId(id))}
        />
      }
    />
  );
}

function TandemMemorySection(props: {
  readonly label: string;
  readonly saved: string;
  readonly disabled: boolean;
  readonly onSave: (memory: string) => void;
}) {
  const m = useMessages();
  const [draft, setDraft] = useState<string | null>(null);
  // The input is uncontrolled, so a new key is what replaces its text.
  const [revision, setRevision] = useState(0);
  const commit = (memory: string) => {
    props.onSave(memory);
    setDraft(null);
    setRevision((value) => value + 1);
  };
  return (
    <GroupedSection
      title={m(msg`What Tandem remembers on ${{ machine: props.label }}`)}
      footer={m(
        msg(
          'One entry per line, as "- key: fact". Agents replace an entry by its key. Keep passwords and personal details out.',
        ),
      )}
    >
      <FieldRow
        key={`${revision}:${props.saved}`}
        defaultValue={draft ?? props.saved}
        multiline
        disabled={props.disabled}
        onChange={setDraft}
      />
      {draft !== null && draft !== props.saved && !props.disabled ? (
        <ActionRow icon="checkmark" title={m(msg("Save"))} onPress={() => commit(draft)} />
      ) : null}
      {props.saved !== TANDEM_MEMORY_DEFAULT && !props.disabled ? (
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Reset Tandem memory to default"))}
          onPress={() => commit(TANDEM_MEMORY_DEFAULT)}
        />
      ) : null}
    </GroupedSection>
  );
}

function StreamSection(props: {
  readonly label: string;
  readonly fps: number;
  readonly disabled: boolean;
  readonly onSave: (patch: ServerSettingsPatch) => void;
}) {
  const m = useMessages();
  const title = m(msg("Listening screen stream"));
  const fpsLabel = (fps: number) => (fps === 0 ? m(msg("Off")) : m(msg`${{ fps }} fps`));
  return (
    <GroupedSection
      title={m(msg`Tandem screen stream on ${{ machine: props.label }}`)}
      footer={m(
        msg(
          "While the pill's mic is on, the changed parts of the active display go to the click finder, so clicks don't wait for an upload. It keeps the last 10 in memory only and erases them when the mic goes off. Only used with a click finder URL, never through TruSphere.",
        ),
      )}
    >
      <ValueRow
        label={title}
        value={fpsLabel(props.fps)}
        chevron="menu"
        disabled={props.disabled}
        menu={
          <MenuOverlay
            accessibilityTitle={`${title}, ${fpsLabel(props.fps)}`}
            items={TANDEM_STREAM_FPS_OPTIONS.map((fps) => ({
              id: String(fps),
              title: fpsLabel(fps),
              group: "",
              on: fps === props.fps,
            }))}
            onSelect={(id) => {
              const fps = TANDEM_STREAM_FPS_OPTIONS.find((option) => String(option) === id);
              if (fps !== undefined) props.onSave({ desktopControlStreamFps: fps });
            }}
          />
        }
      />
    </GroupedSection>
  );
}

function ClickFinderSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly viaTruSphere: boolean;
  readonly viaTruSphereDisabled: boolean;
  readonly savedUrl: string;
  readonly keySaved: boolean;
  readonly urlDisabled: boolean;
  readonly keyDisabled: boolean;
  readonly onSave: (patch: ServerSettingsPatch) => void;
}) {
  const m = useMessages();
  const [url, setUrl] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [revision, setRevision] = useState(0);
  const status = AsyncResult.getOrElse(
    useAtomValue(clickFinderStatus({ environmentId: props.environmentId, input: {} })),
    () => null,
  );
  const saveUrl = (next: string) => {
    props.onSave({ desktopControlClickFinderUrl: next.trim() });
    setUrl(null);
    setRevision((value) => value + 1);
  };
  const saveKey = (next: string) => {
    props.onSave({ desktopControlClickFinderKey: next });
    setKey("");
    setRevision((value) => value + 1);
  };
  return (
    <GroupedSection
      title={m(msg`Tandem click finder on ${{ machine: props.label }}`)}
      footer={m(
        msg(
          'A Holo-3.1 server that finds things on screen from a description, so agents can click "the Send button" instead of guessing pixels. Without a URL it goes through your signed-in TruSphere account, where clicks take turns when several people click at once. The key is sent to the URL as a bearer token.',
        ),
      )}
    >
      <ToggleRow
        key="via-trusphere"
        title={m(msg("Use TruSphere click finder"))}
        {...(status === null ? {} : { description: clickFinderStatusLabel(status, m) })}
        value={props.viaTruSphere}
        disabled={props.viaTruSphereDisabled}
        onChange={(value) => props.onSave({ desktopControlClickFinderViaTruSphere: value })}
      />
      <FieldRow
        key={`url:${revision}:${props.savedUrl}`}
        label={m(msg("Click finder URL"))}
        placeholder="http://host:8091"
        defaultValue={url ?? props.savedUrl}
        verbatim
        disabled={props.urlDisabled}
        onChange={setUrl}
      />
      {url !== null && url.trim() !== props.savedUrl && !props.urlDisabled ? (
        <ActionRow
          icon="checkmark"
          title={m(msg("Save click finder URL"))}
          onPress={() => saveUrl(url)}
        />
      ) : null}
      <FieldRow
        key={`key:${revision}`}
        label={m(msg("Click finder key"))}
        defaultValue={key}
        secret
        stored={props.keySaved}
        disabled={props.keyDisabled}
        onChange={setKey}
      />
      {key !== "" && !props.keyDisabled ? (
        <ActionRow
          icon="checkmark"
          title={m(msg("Save click finder key"))}
          onPress={() => saveKey(key)}
        />
      ) : null}
      {props.keySaved && !props.keyDisabled ? (
        <ActionRow
          icon="trash"
          title={m(msg("Clear click finder key"))}
          destructive
          onPress={() => saveKey("")}
        />
      ) : null}
    </GroupedSection>
  );
}
