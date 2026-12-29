import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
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
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  TANDEM_KOKORO_VOICES,
  type TruSphereVoiceAvailability,
} from "@t3tools/contracts/tandemVoice";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { tandemVoicePreview, tandemVoiceState } from "../../state/tandemVoice.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ActionRow, ToggleRow, ValueRow } from "./controls.tsx";

/** Settings > Tandem > Voice: whether replies are read aloud, by whom, and in which voice. */
export function TandemVoiceSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The server's platform. */
  readonly os: string;
  readonly settings: ServerSettings;
  readonly availability: TruSphereVoiceAvailability | null;
  readonly locked: (key: keyof ServerSettings) => boolean;
  readonly managedText: string | null;
  readonly save: (patch: ServerSettingsPatch) => void;
}) {
  const { environmentId, settings, availability, locked, save } = props;
  const m = useMessages();
  const engines = tandemReplyEngineOptions(props.os, availability, m);
  const engine = tandemReplyEngineChoice(props.os, settings, availability);
  const engineTitle = m(msg("Tandem voice"));
  const engineLabel = engines.find((option) => option.id === engine)?.label ?? "";
  const voice = TANDEM_KOKORO_VOICES.find((entry) => entry.id === settings.tandemVoiceKokoroVoice);
  const voiceTitle = m(msg("Kokoro voice"));
  const voiceLabel = voice ? tandemVoiceLabel(voice) : settings.tandemVoiceKokoroVoice;
  const speedTitle = m(msg("Speaking speed"));
  const speedLabel = tandemVoiceSpeedLabel(settings.tandemVoiceSpeed);

  return (
    <GroupedSection
      title={m(msg`Tandem voice on ${{ machine: props.label }}`)}
      footer={[
        tandemVoiceProviderDescription(tandemVoiceProviderOptions(availability, m), m),
        props.managedText ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <ToggleRow
        title={m(msg("Read replies aloud"))}
        description={m(msg("Off, Tandem reads a reply only when you ask to hear it."))}
        value={settings.tandemVoiceReplies}
        disabled={locked("tandemVoiceReplies")}
        onChange={(value) => save({ tandemVoiceReplies: value })}
      />
      <ValueRow
        label={engineTitle}
        value={engineLabel}
        chevron="menu"
        disabled={locked("tandemVoiceEngine") || locked("desktopControlVoiceProvider")}
        menu={
          <MenuOverlay
            accessibilityTitle={`${engineTitle}, ${engineLabel}`}
            items={engines.map((option) => ({
              id: option.id,
              title: option.label,
              group: "",
              on: option.id === engine,
            }))}
            onSelect={(id) => {
              const option = engines.find((candidate) => candidate.id === id);
              if (option !== undefined) save(tandemReplyEnginePatch(option.id));
            }}
          />
        }
      />
      {engine === "kokoro" ? (
        <ValueRow
          label={voiceTitle}
          value={voiceLabel}
          chevron="menu"
          disabled={locked("tandemVoiceKokoroVoice")}
          menu={
            <MenuOverlay
              accessibilityTitle={`${voiceTitle}, ${voiceLabel}`}
              items={TANDEM_KOKORO_VOICES.map((entry) => ({
                id: entry.id,
                title: tandemVoiceLabel(entry),
                group: entry.accent,
                on: entry.id === settings.tandemVoiceKokoroVoice,
              }))}
              onSelect={(id) => save({ tandemVoiceKokoroVoice: id })}
            />
          }
        />
      ) : null}
      {engine === "kokoro" ? (
        <ValueRow
          label={speedTitle}
          value={speedLabel}
          chevron="menu"
          disabled={locked("tandemVoiceSpeed")}
          menu={
            <MenuOverlay
              accessibilityTitle={`${speedTitle}, ${speedLabel}`}
              items={TANDEM_VOICE_SPEED_OPTIONS.map((speed) => ({
                id: String(speed),
                title: tandemVoiceSpeedLabel(speed),
                group: "",
                on: speed === settings.tandemVoiceSpeed,
              }))}
              onSelect={(id) => save({ tandemVoiceSpeed: Number(id) })}
            />
          }
        />
      ) : null}
      {engine === "gemini_live" ? null : (
        <PreviewRow
          environmentId={environmentId}
          kokoro={engine === "kokoro"}
          {...(engine === "kokoro"
            ? { voice: settings.tandemVoiceKokoroVoice, speed: settings.tandemVoiceSpeed }
            : {})}
        />
      )}
    </GroupedSection>
  );
}

/** Speaks a short sample on the Tandem machine; for Kokoro, also says how its download goes. */
function PreviewRow(props: {
  readonly environmentId: EnvironmentId;
  readonly kokoro: boolean;
  readonly voice?: string;
  readonly speed?: number;
}) {
  const { environmentId } = props;
  const m = useMessages();
  const canPreview = useAtomValue(tandemVoicePreview.permissionAtom(environmentId));
  const stateAtom = tandemVoiceState({ environmentId, input: {} });
  const state = AsyncResult.getOrElse(useAtomValue(stateAtom), () => null);
  const refresh = useAtomRefresh(stateAtom);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const install = state?.kokoro.state;
  const downloading = props.kokoro && (install === "downloading" || install === "downloadable");
  // Polls the environment's download progress while it runs.
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(refresh, 1_000);
    return () => clearInterval(timer);
  }, [downloading, refresh]);
  if (!canPreview) return null;
  return (
    <ActionRow
      icon="play.fill"
      title={m(msg("Preview"))}
      busy={busy}
      problem={problem}
      line={
        props.kokoro && state !== null
          ? tandemSpeechModelStatus("Kokoro", state.kokoro, m)
          : undefined
      }
      onPress={async () => {
        setBusy(true);
        setProblem(undefined);
        const result = await runAtomCommand(appAtomRegistry, tandemVoicePreview, {
          environmentId,
          input: {
            ...(props.voice === undefined ? {} : { engine: "kokoro" as const, voice: props.voice }),
            ...(props.speed === undefined ? {} : { speed: props.speed }),
          },
        });
        setBusy(false);
        if (result._tag === "Success" && !result.value.spoken) setProblem(result.value.reason);
      }}
    />
  );
}
