import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope, type EnvironmentSpeechModel } from "@t3tools/contracts";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useNavigation, useRoute } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { View } from "react-nitro-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  cancelVoiceModelDownload,
  installVoiceModel,
  selectVoiceModel,
  voiceConnectionAtom,
  voiceModelsAtom,
  voiceStatusAtom,
} from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import {
  ActionRow,
  ChoiceRow,
  ConfirmRow,
  Note,
  NOT_AVAILABLE_YET,
  SettingsPage,
  TextBlock,
} from "./controls.tsx";
import { settingsTargetsAtom } from "./EnvironmentPicker.tsx";

export function VoiceScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const targets = useAtomValue(settingsTargetsAtom).filter(
    (target) => target.serverConfig.environment.capabilities.voiceTranscription === true,
  );
  return (
    <SettingsPage>
      <GroupedSection
        title={m(msg("Transcribe on"))}
        footer={m(
          msg(
            "The trial dictates with Apple's on-device speech model. Sending audio to an environment, and cloud transcription, are not in the trial yet.",
          ),
        )}
      >
        <ChoiceRow title={m(msg("This device"))} selected onPress={() => undefined} />
      </GroupedSection>
      <GroupedSection
        title={m(msg("Environment transcription models"))}
        footer={m(msg("Other clients use these when they transcribe on an environment."))}
      >
        {targets.length === 0 ? (
          <TextBlock lines={[m(msg("No connected environment can run transcription models."))]} />
        ) : null}
        {targets.map((target) => (
          <GroupedRow
            key={target.environmentId}
            icon="waveform"
            title={target.label}
            chevron
            onPress={() => navigation.push("VoiceModels", { environmentId: target.environmentId })}
          />
        ))}
      </GroupedSection>
      <GroupedSection
        title={m(msg("Microphones"))}
        footer={m(
          msg(
            "Choosing a preferred microphone needs native audio routes the trial does not have yet.",
          ),
        )}
      >
        <GroupedRow
          icon="mic"
          title={m(msg("Preferred microphone"))}
          detail={m(NOT_AVAILABLE_YET)}
        />
      </GroupedSection>
    </SettingsPage>
  );
}

const isDownloading = (model: EnvironmentSpeechModel) =>
  model.state === "downloading" || model.state === "verifying";

const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

export function VoiceModelsScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["VoiceModels"];
  const connection = useAtomValue(voiceConnectionAtom(environmentId));
  const status = AsyncResult.getOrElse(useAtomValue(voiceStatusAtom(environmentId)), () => null);
  const modelsAtom = voiceModelsAtom(environmentId);
  const modelsResult = useAtomValue(modelsAtom);
  const refreshModels = useAtomRefresh(modelsAtom);
  const refreshStatus = useAtomRefresh(voiceStatusAtom(environmentId));
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const models = AsyncResult.getOrElse(modelsResult, () => null)?.models ?? [];
  const downloading = busy !== null || models.some(isDownloading);

  // The environment reports download progress only when asked, so poll while one runs.
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(refreshModels, 1_000);
    return () => clearInterval(timer);
  }, [downloading, refreshModels]);

  const ready = connection !== null && status?.supported === true && canManage;
  const run = async <A, E>(
    key: string,
    command: AtomCommand<
      { readonly prepared: NonNullable<typeof connection>; readonly modelId: string },
      A,
      E
    >,
    modelId: string,
  ) => {
    if (connection === null || busy !== null) return;
    setBusy(key);
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, command, {
      prepared: connection,
      modelId,
    });
    setBusy(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure) ?? failure.message)
          : String(failure),
      );
    }
    refreshModels();
    refreshStatus();
  };

  if (connection === null) {
    return (
      <SettingsPage>
        <Note>
          {m(
            msg(
              "This environment is not connected, or this connection can't use its voice models.",
            ),
          )}
        </Note>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage>
      {status?.supported === false ? <Note>{status.reason}</Note> : null}
      {canManage ? null : (
        <Note>{m(msg("This connection can't change this environment's settings."))}</Note>
      )}
      <GroupedSection
        {...(modelsResult._tag === "Initial"
          ? { footer: m(msg("Loading models…")) }
          : models.length === 0
            ? { footer: m(msg("This environment has no models to list.")) }
            : {})}
      >
        {models.map((model) => {
          const percent =
            model.state === "downloading" || model.state === "verifying"
              ? speechModelDownloadPercent(model.downloaded ?? 0, model.size)
              : null;
          const detail = [
            megabytes(model.size),
            model.languages.length > 3
              ? m(
                  msg("{count, plural, one {{count} language} other {{count} languages}}", {
                    count: model.languages.length,
                  }),
                )
              : model.languages.join(", ").toUpperCase(),
            model.recommended ? m(msg("Recommended")) : undefined,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <View key={model.id}>
              <TextBlock
                title={
                  model.active ? m(msg("{model} (in use)", { model: model.name })) : model.name
                }
                lines={[
                  model.description,
                  detail,
                  percent === null
                    ? undefined
                    : model.state === "verifying"
                      ? m(msg("Verifying…"))
                      : m(msg("Downloading {percent}%", { percent })),
                ]}
              />
              {model.state === "downloadable" ? (
                <ConfirmRow
                  icon="arrow.down.circle"
                  title={m(msg("Download", { $context: "verb" }))}
                  confirmTitle={m(
                    msg("Download {size} and use it for transcription?", {
                      size: megabytes(model.size),
                    }),
                  )}
                  disabled={!ready || busy !== null}
                  onConfirm={() => void run(model.id, installVoiceModel, model.id)}
                />
              ) : null}
              {isDownloading(model) ? (
                <ActionRow
                  icon="xmark.circle"
                  title={m(msg("Cancel download"))}
                  disabled={!ready}
                  onPress={() => void run(`cancel:${model.id}`, cancelVoiceModelDownload, model.id)}
                />
              ) : null}
              {model.state === "installed" && !model.active ? (
                <ActionRow
                  icon="checkmark.circle"
                  title={m(msg("Use this model"))}
                  busy={busy === `select:${model.id}`}
                  disabled={!ready}
                  onPress={() => void run(`select:${model.id}`, selectVoiceModel, model.id)}
                />
              ) : null}
            </View>
          );
        })}
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </SettingsPage>
  );
}
