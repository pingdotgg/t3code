import { clickFinderStatusLabel } from "@t3tools/client-runtime/contract-labels";
import {
  effectiveTandemVoiceProvider,
  hasTandemPill,
  isTandemEnabled,
  TANDEM_STREAM_FPS_OPTIONS,
  tandemVoiceModePatch,
  tandemVoiceProviderDescription,
  tandemVoiceProviderOptions,
} from "@t3tools/client-runtime/tandem-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { clickFinderStatus, desktopTandemVoiceAvailability } from "../../state/desktopControl";
import { useEnvironmentQuery, useEnvironmentQueryData } from "../../state/query";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { ScopedSwitch } from "./ScopedSwitch";
import { SecretInput } from "./SecretInput";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";
import { TandemCursorSettings } from "./TandemCursorSettings";
import { TandemMemorySettings } from "./TandemMemorySettings";
import { TandemModelSettings } from "./TandemModelSettings";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function TandemSettingsPanel() {
  const subsection = useSettingsSubsection();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();

  if (scope.kind === "project" || scope.kind === "checkout") {
    return (
      <TandemNotice>
        <T>Tandem is set up per machine. Choose a machine or all environments above.</T>
      </TandemNotice>
    );
  }
  if (
    !connectedEnvironments.some(
      (environment) => environment.serverConfig?.featureFlags?.desktopControl === true,
    )
  ) {
    return (
      <TandemNotice>
        <T>No connected machine in this selection offers Tandem.</T>
      </TandemNotice>
    );
  }
  if (!settings.enableDesktopControl) {
    return (
      <TandemNotice>
        <T>
          Tandem is off. Turn it on in{" "}
          <Link to="/settings/labs" className="underline underline-offset-2">
            Labs
          </Link>
          .
        </T>
      </TandemNotice>
    );
  }
  const pill = connectedEnvironments.some(
    (environment) =>
      isTandemEnabled(environment.serverConfig) && hasTandemPill(environment.serverConfig),
  );
  return (
    <SettingsPageContainer>
      {pill ? (
        <>
          <SettingsSection {...subsection("tandem-cursor")}>
            <TandemCursorSettings />
          </SettingsSection>
          <SettingsSection {...subsection("tandem-voice")}>
            <VoiceProviderRow />
            <VoiceRows />
          </SettingsSection>
        </>
      ) : null}
      <SettingsSection {...subsection("tandem-answers")}>
        <TandemMemorySettings />
        <TaskLedgerRow />
      </SettingsSection>
      <SettingsSection {...subsection("tandem-tools")}>
        <ExtendedToolsRow />
      </SettingsSection>
      <SettingsSection {...subsection("tandem-routines")}>
        <RoutineRows />
      </SettingsSection>
      <SettingsSection {...subsection("tandem-models")}>
        <TandemModelSettings />
      </SettingsSection>
      <SettingsSection {...subsection("tandem-click-finder")}>
        <ClickFinderRows />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function TandemNotice({ children }: { readonly children: ReactNode }) {
  return (
    <SettingsPageContainer>
      <p className="text-sm text-muted-foreground">{children}</p>
    </SettingsPageContainer>
  );
}

function RoutineRows() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("tandem-routines")}
      settingKeys={["tandemRoutinesEnabled"]}
      description={gt`Agents can save and replay named desktop routines, and save screenshots or short screen clips as files.`}
      control={
        <ScopedSwitch
          settingKeys={["tandemRoutinesEnabled"]}
          checked={settings.tandemRoutinesEnabled}
          onCheckedChange={(checked) => updateSettings({ tandemRoutinesEnabled: Boolean(checked) })}
          aria-label={gt`Routines and screen capture`}
        />
      }
    />
  );
}

function VoiceProviderRow() {
  const searchableSetting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const m = useMessages();
  const environmentId = connectedEnvironments.find((environment) =>
    isTandemEnabled(environment.serverConfig),
  )?.environmentId;
  const availability = useEnvironmentQueryData(
    environmentId === undefined
      ? null
      : desktopTandemVoiceAvailability({ environmentId, input: {} }),
  );
  const options = tandemVoiceProviderOptions(availability, m);
  const selected = effectiveTandemVoiceProvider(settings.desktopControlVoiceProvider, availability);
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("desktop-control-voice-provider")}
      settingKeys={["desktopControlVoiceProvider"]}
      description={tandemVoiceProviderDescription(options, m)}
      control={
        <Select
          value={selected}
          onValueChange={(next) => {
            const option = options.find((candidate) => candidate.id === next);
            if (option !== undefined) updateSettings({ desktopControlVoiceProvider: option.id });
          }}
        >
          <SelectTrigger size="sm" className="w-44 shrink-0" aria-label={gt`Tandem voice`}>
            <SelectValue>{options.find((option) => option.id === selected)?.label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {options.map((option) => (
              <SelectItem hideIndicator key={option.id} value={option.id}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function VoiceRows() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <>
      <SettingsRow
        serverScoped
        {...searchableSetting("desktop-control-careful-voice")}
        settingKeys={["desktopControlCarefulVoice"]}
        description={gt`When you talk to the pill, it sends only finished sentences, after you pause. It waits longer after "um", "and" or a comma. Press Return or the send button to send right away. Tandem starts on its best guess while you're still talking and adjusts as the rest arrives. If it can't guess yet, it waits quietly, and asks a short question once you've been quiet for a few seconds.`}
        control={
          <ScopedSwitch
            settingKeys={["desktopControlCarefulVoice"]}
            checked={settings.desktopControlCarefulVoice}
            onCheckedChange={(checked) =>
              updateSettings(tandemVoiceModePatch("desktopControlCarefulVoice", Boolean(checked)))
            }
            aria-label={gt`Wait for finished sentences`}
          />
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("desktop-control-realtime-voice")}
        settingKeys={["desktopControlRealtimeVoice"]}
        description={gt`Tandem starts on your words while you speak. Sends wait until you finish.`}
        control={
          <ScopedSwitch
            settingKeys={["desktopControlRealtimeVoice"]}
            checked={settings.desktopControlRealtimeVoice}
            onCheckedChange={(checked) =>
              updateSettings(tandemVoiceModePatch("desktopControlRealtimeVoice", Boolean(checked)))
            }
            aria-label={gt`Real-time voice (experimental)`}
          />
        }
      />
    </>
  );
}

function TaskLedgerRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("tandem-task-ledger")}
      settingKeys={["tandemTaskLedgerEnabled"]}
      description={gt`Tandem keeps a task list that survives across conversations and hears when the threads it dispatched finish. Pill replies stay under 100 characters, and longer answers open in a scrollable reader card.`}
      control={
        <ScopedSwitch
          settingKeys={["tandemTaskLedgerEnabled"]}
          checked={settings.tandemTaskLedgerEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ tandemTaskLedgerEnabled: Boolean(checked) })
          }
          aria-label={gt`Task ledger & reader card (experimental)`}
        />
      }
    />
  );
}

/** Says how many people share the click finder, so a slow click doesn't look like a broken one. */
function ClickFinderStatus({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const m = useMessages();
  const { data } = useEnvironmentQuery(clickFinderStatus({ environmentId, input: {} }));
  if (data === null) return null;
  const text = clickFinderStatusLabel(data, m);
  return <span className="block tabular-nums">{label === null ? text : `${label}: ${text}`}</span>;
}

function ClickFinderRows() {
  const { connectedEnvironments } = useSettingsScope();
  const macs = connectedEnvironments.filter((environment) =>
    isTandemEnabled(environment.serverConfig),
  );
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const keySaved =
    typeof settings.desktopControlClickFinderKey !== "string" ||
    settings.desktopControlClickFinderKey !== "";
  const fpsLabel = (fps: number) => (fps === 0 ? gt`Off` : gt`${{ fps }} fps`);
  return (
    <>
      <SettingsRow
        serverScoped
        {...searchableSetting("tandem-click-finder-trusphere")}
        settingKeys={["desktopControlClickFinderViaTruSphere"]}
        description={gt`Route click-by-description lookups through your signed-in TruSphere account when no custom Click finder URL is set. When several people click at once, clicks take turns.`}
        status={macs.map(({ environmentId, label }) => (
          <ClickFinderStatus
            key={environmentId}
            environmentId={environmentId}
            label={macs.length > 1 ? label : null}
          />
        ))}
        control={
          <ScopedSwitch
            settingKeys={["desktopControlClickFinderViaTruSphere"]}
            checked={settings.desktopControlClickFinderViaTruSphere}
            onCheckedChange={(checked) =>
              updateSettings({ desktopControlClickFinderViaTruSphere: Boolean(checked) })
            }
            aria-label={gt`Use TruSphere click finder`}
          />
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("tandem-click-finder-url")}
        settingKeys={["desktopControlClickFinderUrl"]}
        description={gt`A Holo-3.1 server that finds things on screen from a description, so agents can click "the Send button" instead of guessing pixels. Overrides TruSphere when set; leave empty to use TruSphere or turn this off.`}
        control={
          <DraftInput
            size="sm"
            className="w-full @min-[32rem]/settings-row:w-56"
            value={settings.desktopControlClickFinderUrl}
            placeholder="http://host:8091"
            spellCheck={false}
            aria-label={gt`Click finder URL`}
            onCommit={(next) => updateSettings({ desktopControlClickFinderUrl: next.trim() })}
          />
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("tandem-click-finder-key")}
        settingKeys={["desktopControlClickFinderKey"]}
        description={gt`Sent as a bearer token to the click finder above. Kept in this server's secret store.`}
        control={
          <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
            <SecretInput
              size="sm"
              className="min-w-0 flex-1"
              configured={keySaved}
              value=""
              aria-label={gt`Click finder key`}
              onCommit={(desktopControlClickFinderKey) =>
                updateSettings({ desktopControlClickFinderKey })
              }
            />
            {keySaved ? (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-destructive"
                onClick={() => updateSettings({ desktopControlClickFinderKey: "" })}
                aria-label={gt`Clear click finder key`}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
          </div>
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("tandem-stream-fps")}
        settingKeys={["desktopControlStreamFps"]}
        description={gt`While the pill's mic is on, the changed parts of the active display go to the click finder, so clicks don't wait for an upload. It keeps the last 10 in memory only and erases them when the mic goes off. Only used with a click finder URL, never through TruSphere.`}
        control={
          <Select
            value={String(settings.desktopControlStreamFps)}
            onValueChange={(next) => {
              const fps = TANDEM_STREAM_FPS_OPTIONS.find((option) => String(option) === next);
              if (fps !== undefined) updateSettings({ desktopControlStreamFps: fps });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-24 shrink-0"
              aria-label={gt`Listening screen stream`}
            >
              <SelectValue>{fpsLabel(settings.desktopControlStreamFps)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {TANDEM_STREAM_FPS_OPTIONS.map((fps) => (
                <SelectItem hideIndicator key={fps} value={String(fps)}>
                  {fpsLabel(fps)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </>
  );
}

function ExtendedToolsRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("tandem-extended-tools")}
      settingKeys={["tandemExtendedToolsEnabled"]}
      description={gt`Gives agents tools that read the screen as text and work with controls, windows and browser tabs by name, instead of working from screenshots.`}
      control={
        <ScopedSwitch
          settingKeys={["tandemExtendedToolsEnabled"]}
          checked={settings.tandemExtendedToolsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ tandemExtendedToolsEnabled: Boolean(checked) })
          }
          aria-label={gt`Extended tools`}
        />
      }
    />
  );
}
