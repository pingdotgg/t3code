import { useAtomValue } from "@effect/atom-react";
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
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  TANDEM_KOKORO_VOICES,
  type TruSphereVoiceAvailability,
} from "@t3tools/contracts/tandemVoice";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { useEnvironmentQuery } from "../../../state/query";
import { tandemVoicePreview, tandemVoiceState } from "../../../state/tandemVoice";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSelectRow } from "./SettingsSelectRow";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/** Settings > Tandem > Voice: whether replies are read aloud, by whom, and in which voice. */
export function TandemVoiceRows({
  environmentId,
  os,
  settings,
  availability,
  locked,
  save,
}: {
  readonly environmentId: EnvironmentId;
  /** The server's platform. */
  readonly os: string;
  readonly settings: ServerSettings;
  readonly availability: TruSphereVoiceAvailability | null;
  readonly locked: (...keys: string[]) => boolean;
  readonly save: (patch: ServerSettingsPatch) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const engines = tandemReplyEngineOptions(os, availability, m);
  const engine = tandemReplyEngineChoice(os, settings, availability);
  const voice = TANDEM_KOKORO_VOICES.find((entry) => entry.id === settings.tandemVoiceKokoroVoice);
  return (
    <>
      <SettingsSwitchRow
        icon="speaker.wave.2"
        label={gt`Read replies aloud`}
        subtitle={gt`Off, Tandem reads a reply only when you ask to hear it.`}
        value={settings.tandemVoiceReplies}
        disabled={locked("tandemVoiceReplies")}
        onValueChange={(value) => void save({ tandemVoiceReplies: value })}
      />
      <SettingsSelectRow
        borderTop
        label={gt`Tandem voice`}
        value={engines.find((option) => option.id === engine)?.label ?? ""}
        actions={
          locked("tandemVoiceEngine", "desktopControlVoiceProvider")
            ? []
            : engines.map((option) => ({
                id: option.id,
                title: option.label,
                state: option.id === engine ? "on" : "off",
              }))
        }
        onSelect={(id) => {
          const option = engines.find((candidate) => candidate.id === id);
          if (option !== undefined) void save(tandemReplyEnginePatch(option.id));
        }}
      />
      {engine === "kokoro" ? (
        <>
          <SettingsSelectRow
            borderTop
            label={gt`Kokoro voice`}
            value={voice ? tandemVoiceLabel(voice) : settings.tandemVoiceKokoroVoice}
            actions={
              locked("tandemVoiceKokoroVoice")
                ? []
                : TANDEM_KOKORO_VOICES.map((entry) => ({
                    id: entry.id,
                    title: tandemVoiceLabel(entry),
                    state: entry.id === settings.tandemVoiceKokoroVoice ? "on" : "off",
                  }))
            }
            onSelect={(id) => void save({ tandemVoiceKokoroVoice: id })}
          />
          <SettingsSelectRow
            borderTop
            label={gt`Speaking speed`}
            value={tandemVoiceSpeedLabel(settings.tandemVoiceSpeed)}
            actions={
              locked("tandemVoiceSpeed")
                ? []
                : TANDEM_VOICE_SPEED_OPTIONS.map((speed) => ({
                    id: String(speed),
                    title: tandemVoiceSpeedLabel(speed),
                    state: speed === settings.tandemVoiceSpeed ? "on" : "off",
                  }))
            }
            onSelect={(id) => void save({ tandemVoiceSpeed: Number(id) })}
          />
          <KokoroStatus environmentId={environmentId} />
        </>
      ) : null}
      {engine === "gemini_live" ? null : (
        <PreviewRow
          environmentId={environmentId}
          {...(engine === "kokoro"
            ? { voice: settings.tandemVoiceKokoroVoice, speed: settings.tandemVoiceSpeed }
            : {})}
        />
      )}
    </>
  );
}

function KokoroStatus({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const { data, refresh } = useEnvironmentQuery(tandemVoiceState({ environmentId, input: {} }));
  const state = data?.kokoro.state;
  const downloading = state === "downloading" || state === "downloadable";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll the environment's download progress while it runs.
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(refresh, 1_000);
    return () => clearInterval(timer);
  }, [downloading, refresh]);
  if (data === null) return null;
  return (
    <Text className="border-t border-border-subtle px-4 py-3 text-sm text-foreground-muted">
      {tandemSpeechModelStatus("Kokoro", data.kokoro, m)}
    </Text>
  );
}

/** Speaks a short sample on the Tandem machine, in the voice shown. */
function PreviewRow({
  environmentId,
  voice,
  speed,
}: {
  readonly environmentId: EnvironmentId;
  readonly voice?: string;
  readonly speed?: number;
}) {
  const gt = useGT();
  const canPreview = useAtomValue(tandemVoicePreview.permissionAtom(environmentId));
  const preview = useAtomCommand(tandemVoicePreview);
  const [playing, setPlaying] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (!canPreview) return null;
  return (
    <View className="gap-2 border-t border-border-subtle px-4 py-3">
      <Button
        size="compact"
        icon="play.fill"
        label={gt`Preview`}
        loading={playing}
        onPress={async () => {
          setPlaying(true);
          setNote(null);
          const result = await preview({
            environmentId,
            input: {
              ...(voice === undefined ? {} : { engine: "kokoro" as const, voice }),
              ...(speed === undefined ? {} : { speed }),
            },
          });
          setPlaying(false);
          if (result._tag === "Success" && !result.value.spoken) {
            setNote(result.value.reason ?? null);
          }
        }}
      />
      {note ? <Text className="text-sm text-foreground-muted">{note}</Text> : null}
    </View>
  );
}
