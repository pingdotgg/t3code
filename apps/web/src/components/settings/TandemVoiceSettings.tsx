import { useAtomValue } from "@effect/atom-react";
import {
  isTandemEnabled,
  tandemVoiceProviderDescription,
  tandemVoiceProviderOptions,
} from "@t3tools/client-runtime/tandem-settings";
import {
  TANDEM_VOICE_SPEED_OPTIONS,
  tandemSpeechModelStatus,
  tandemReplyEngineChoice,
  tandemReplyEngineOptions,
  tandemReplyEnginePatch,
  tandemVoiceLabel,
  tandemVoiceSpeedLabel,
} from "@t3tools/client-runtime/tandem-voice";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { TANDEM_KOKORO_VOICES } from "@t3tools/contracts/tandemVoice";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import {
  desktopTandemVoiceAvailability,
  desktopTandemVoicePreview,
  desktopTandemVoiceState,
} from "../../state/desktopControl";
import { useEnvironmentQuery, useEnvironmentQueryData } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Settings > Tandem > Voice: whether replies are read aloud, by whom, and in which voice. */
export function TandemVoiceSettings() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const environment = connectedEnvironments.find((candidate) =>
    isTandemEnabled(candidate.serverConfig),
  );
  const environmentId = environment?.environmentId;
  const os = environment?.serverConfig?.environment.platform.os;
  const availability = useEnvironmentQueryData(
    environmentId === undefined
      ? null
      : desktopTandemVoiceAvailability({ environmentId, input: {} }),
  );
  const engines = tandemReplyEngineOptions(os, availability, m);
  const engine = tandemReplyEngineChoice(os, settings, availability);
  const kokoro = engine === "kokoro";

  return (
    <>
      <SettingsRow
        serverScoped
        {...searchableSetting("tandem-voice-replies")}
        settingKeys={["tandemVoiceReplies"]}
        description={gt`Tandem reads every reply aloud. Off, it reads one only when you ask to hear it. Agents can turn this on or off for you.`}
        control={
          <ScopedSwitch
            settingKeys={["tandemVoiceReplies"]}
            checked={settings.tandemVoiceReplies}
            onCheckedChange={(checked) => updateSettings({ tandemVoiceReplies: Boolean(checked) })}
            aria-label={gt`Read replies aloud`}
          />
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("desktop-control-voice-provider")}
        settingKeys={["tandemVoiceEngine", "desktopControlVoiceProvider"]}
        description={
          engine === "gemini_live"
            ? tandemVoiceProviderDescription(tandemVoiceProviderOptions(availability, m), m)
            : kokoro
              ? gt`Kokoro is a natural voice that runs on this machine and starts speaking in about half a second.`
              : gt`Apple's system voice, set in System Settings > Accessibility > Spoken Content. Speech is turned into text on this Mac.`
        }
        status={
          kokoro && environmentId !== undefined ? (
            <KokoroStatus environmentId={environmentId} />
          ) : null
        }
        control={
          <div className="flex shrink-0 items-center gap-2">
            <Select
              value={engine}
              onValueChange={(next) => {
                const option = engines.find((candidate) => candidate.id === next);
                if (option !== undefined) updateSettings(tandemReplyEnginePatch(option.id));
              }}
            >
              <SelectTrigger size="sm" className="w-56" aria-label={gt`Tandem voice`}>
                <SelectValue>
                  {engines.find((option) => option.id === engine)?.label ?? engine}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {engines.map((option) => (
                  <SelectItem hideIndicator key={option.id} value={option.id}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {engine === "apple" && environmentId !== undefined ? (
              <PreviewButton environmentId={environmentId} />
            ) : null}
          </div>
        }
      />
      {kokoro ? (
        <>
          <SettingsRow
            serverScoped
            {...searchableSetting("tandem-voice-kokoro-voice")}
            settingKeys={["tandemVoiceKokoroVoice"]}
            description={gt`The Kokoro voice Tandem reads in.`}
            control={
              <div className="flex shrink-0 items-center gap-2">
                <Select
                  value={settings.tandemVoiceKokoroVoice}
                  onValueChange={(next) => {
                    if (typeof next === "string") updateSettings({ tandemVoiceKokoroVoice: next });
                  }}
                >
                  <SelectTrigger size="sm" className="w-56" aria-label={gt`Kokoro voice`}>
                    <SelectValue>
                      {(() => {
                        const voice = TANDEM_KOKORO_VOICES.find(
                          (entry) => entry.id === settings.tandemVoiceKokoroVoice,
                        );
                        return voice ? tandemVoiceLabel(voice) : settings.tandemVoiceKokoroVoice;
                      })()}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {TANDEM_KOKORO_VOICES.map((voice) => (
                      <SelectItem hideIndicator key={voice.id} value={voice.id}>
                        {tandemVoiceLabel(voice)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {environmentId !== undefined ? (
                  <PreviewButton
                    environmentId={environmentId}
                    voice={settings.tandemVoiceKokoroVoice}
                    speed={settings.tandemVoiceSpeed}
                  />
                ) : null}
              </div>
            }
          />
          <SettingsRow
            serverScoped
            {...searchableSetting("tandem-voice-speed")}
            settingKeys={["tandemVoiceSpeed"]}
            description={gt`How fast Kokoro speaks.`}
            control={
              <Select
                value={String(settings.tandemVoiceSpeed)}
                onValueChange={(next) => updateSettings({ tandemVoiceSpeed: Number(next) })}
              >
                <SelectTrigger size="sm" className="w-24 shrink-0" aria-label={gt`Speaking speed`}>
                  <SelectValue>{tandemVoiceSpeedLabel(settings.tandemVoiceSpeed)}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {TANDEM_VOICE_SPEED_OPTIONS.map((speed) => (
                    <SelectItem hideIndicator key={speed} value={String(speed)}>
                      {tandemVoiceSpeedLabel(speed)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        </>
      ) : null}
    </>
  );
}

/** Kokoro's install state, polled while it downloads. */
function KokoroStatus({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const { data, refresh } = useEnvironmentQuery(
    desktopTandemVoiceState({ environmentId, input: {} }),
  );
  const state = data?.kokoro.state;
  const downloading = state === "downloading" || state === "downloadable";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll the environment's download progress while it runs.
  useEffect(() => {
    if (!downloading) return;
    const timer = window.setInterval(refresh, 1_000);
    return () => window.clearInterval(timer);
  }, [downloading, refresh]);
  if (data === undefined || data === null) return null;
  return (
    <span className="text-xs text-muted-foreground">
      {tandemSpeechModelStatus("Kokoro", data.kokoro, m)}
    </span>
  );
}

/** Speaks a short sample on the Tandem machine, in the voice shown. */
function PreviewButton({
  environmentId,
  voice,
  speed,
}: {
  readonly environmentId: EnvironmentId;
  readonly voice?: string;
  readonly speed?: number;
}) {
  const gt = useGT();
  const canPreview = useAtomValue(desktopTandemVoicePreview.permissionAtom(environmentId));
  const preview = useAtomCommand(desktopTandemVoicePreview);
  const [playing, setPlaying] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (!canPreview) return null;
  return (
    <span className="flex items-center gap-2">
      {note ? <span className="text-xs text-muted-foreground">{note}</span> : null}
      <Button
        size="sm"
        variant="outline"
        disabled={playing}
        onClick={async () => {
          setPlaying(true);
          setNote(null);
          const result = await preview({
            environmentId,
            input: {
              ...(voice === undefined ? {} : { engine: "kokoro", voice }),
              ...(speed === undefined ? {} : { speed }),
            },
          });
          setPlaying(false);
          if (result._tag === "Success" && !result.value.spoken) {
            setNote(result.value.reason ?? null);
          }
        }}
      >
        {gt`Preview`}
      </Button>
    </span>
  );
}
