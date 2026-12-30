import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { tandemHearingModel } from "@t3tools/client-runtime/tandem-voice";
import {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
} from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import {
  runSpeech,
  voiceConnectionAtom,
  voiceSpeechModelsAtom,
} from "../../voice-input/voiceDestination";

/** The speech model the live session needs to hear on a Windows PC by itself. */
export function TandemHearingModelRow({
  environmentId,
  writable,
}: {
  readonly environmentId: EnvironmentId;
  readonly writable: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const connection = useAtomValue(voiceConnectionAtom(environmentId));
  const modelsAtom = voiceSpeechModelsAtom(environmentId);
  const models = AsyncResult.getOrElse(useAtomValue(modelsAtom), () => null)?.models ?? [];
  const refresh = useAtomRefresh(modelsAtom);
  const [requested, setRequested] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const model = tandemHearingModel(models, problem, m);
  const polling = requested || model?.action === "cancel";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll the environment's download progress while it runs.
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(refresh, 1_000);
    return () => clearInterval(timer);
  }, [polling, refresh]);
  if (model === null || connection === null) return null;
  const { id, status, action } = model;
  return (
    <View className="gap-2 border-t border-border-subtle px-4 py-3">
      <Text className="text-sm text-foreground-muted">{status}</Text>
      {action !== null && writable ? (
        <Button
          size="compact"
          tone="secondary"
          label={action === "download" ? gt({ context: "verb" })`Download` : gt`Cancel`}
          loading={requested && action === "download"}
          onPress={async () => {
            setProblem(null);
            if (action === "download") setRequested(true);
            await runSpeech(
              action === "download"
                ? downloadEnvironmentSpeechModel(connection, id)
                : cancelEnvironmentSpeechModelDownload(connection, id),
            ).catch((error: unknown) =>
              setProblem(
                error instanceof Error
                  ? (thrownErrorMessage(error, m) ?? error.message)
                  : String(error),
              ),
            );
            if (action === "download") setRequested(false);
            refresh();
          }}
        />
      ) : null}
    </View>
  );
}
