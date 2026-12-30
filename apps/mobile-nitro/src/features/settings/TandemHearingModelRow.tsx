import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { tandemHearingModel } from "@t3tools/client-runtime/tandem-voice";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  cancelVoiceModelDownload,
  downloadVoiceModel,
  voiceConnectionAtom,
  voiceModelsAtom,
} from "../../state/voice.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { ActionRow } from "./controls.tsx";

/** The speech model the live session needs to hear on a Windows PC by itself. */
export function TandemHearingModelRow(props: {
  readonly environmentId: EnvironmentId;
  readonly writable: boolean;
}) {
  const m = useMessages();
  const connection = useAtomValue(voiceConnectionAtom(props.environmentId));
  const modelsAtom = voiceModelsAtom(props.environmentId);
  const models = AsyncResult.getOrElse(useAtomValue(modelsAtom), () => null)?.models ?? [];
  const refresh = useAtomRefresh(modelsAtom);
  const [requested, setRequested] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const model = tandemHearingModel(models, problem, m);
  const polling = requested || model?.action === "cancel";
  // The environment reports download progress only when asked, so poll while one runs.
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(refresh, 1_000);
    return () => clearInterval(timer);
  }, [polling, refresh]);
  if (model === null || connection === null) return null;
  const { id, status, action } = model;
  return (
    <>
      <GroupedRow
        icon="waveform"
        title={m(msg("Speech model"))}
        subtitle={status}
        subtitleLines={0}
      />
      {action !== null && props.writable ? (
        <ActionRow
          icon={action === "download" ? "arrow.down.circle" : "xmark.circle"}
          title={
            action === "download" ? m(msg("Download speech model")) : m(msg("Cancel download"))
          }
          busy={requested && action === "download"}
          onPress={async () => {
            setProblem(null);
            if (action === "download") setRequested(true);
            const result = await runAtomCommand(
              appAtomRegistry,
              action === "download" ? downloadVoiceModel : cancelVoiceModelDownload,
              { prepared: connection, modelId: id },
            );
            if (action === "download") setRequested(false);
            if (result._tag === "Failure") {
              const failure = squashAtomCommandFailure(result);
              setProblem(
                failure instanceof Error
                  ? (errorDisplayMessage(failure, m) ?? failure.message)
                  : String(failure),
              );
            }
            refresh();
          }}
        />
      ) : null}
    </>
  );
}
