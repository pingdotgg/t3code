import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { msg, useGT } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Progress } from "../../components/ui/Progress";
import { m } from "../../i18n/messages";
import { parakeetModel, type ParakeetState } from "../../native/parakeet";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import {
  deviceVoiceMethod,
  PARAKEET_V3_MODEL_ID,
  parakeetStateAtom,
} from "../voice-input/deviceVoiceMethod";
import { localVoiceTranscriberAtom, voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { appleSpeechNeedsNewerSystem } from "../voice-input/voiceTranscriberResolution";
import { SettingsSection } from "./components/SettingsSection";

const APPLE_SPEECH = "Apple Speech";
const PARAKEET = "Parakeet v3";

function setDeviceVoiceModel(modelId: string | null) {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    transform: () => ({ deviceVoiceModelId: modelId }),
  });
}

// Module-level so a download keeps going, and selects Parakeet, after Settings closes (A3).
function startDownload() {
  void parakeetModel?.download().then((failure) => {
    if (failure) {
      Dialog.alert(m(msg("Could not download Parakeet")), failure);
    } else if (appAtomRegistry.get(parakeetStateAtom)?.status === "ready") {
      setDeviceVoiceModel(PARAKEET_V3_MODEL_ID);
    }
  });
}

async function removeParakeet(selected: boolean) {
  // Files can't be deleted under a running model, so its dictation ends first (A20b).
  if (parakeetModel?.isInUse()) appAtomRegistry.get(voiceInputAtom).session.controller.cancel();
  if (selected) setDeviceVoiceModel(null);
  await parakeetModel?.remove();
}

/** Which engine "This device" uses on iOS: Apple Speech or a downloaded Parakeet. */
export function DeviceVoiceMethodSection() {
  const gt = useGT();
  const parakeet = useAtomValue(parakeetStateAtom);
  const apple = useAtomValue(localVoiceTranscriberAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  if (!parakeet) return null;
  const method = AsyncResult.isSuccess(preferences)
    ? deviceVoiceMethod(preferences.value.deviceVoiceModelId)
    : "apple-speech";
  // A chosen Parakeet without its files (a restored backup) marks neither row until downloaded.
  const parakeetSelected = method === "parakeet" && parakeet.status === "ready";
  const confirmRemove = () =>
    Dialog.confirm({
      title: gt`Remove ${{ model: PARAKEET }}?`,
      message:
        parakeetSelected && apple !== null
          ? gt`Frees about 480 MB. Dictation on this device uses ${{ engine: APPLE_SPEECH }} again.`
          : gt`Deletes the downloaded model from this device.`,
      confirmText: gt({ context: "verb, delete a downloaded model" })`Remove`,
      destructive: true,
      onConfirm: () => void removeParakeet(method === "parakeet"),
    });

  return (
    <>
      <SettingsSection title={gt`Method on this device`}>
        <ListChoiceRow
          label={APPLE_SPEECH}
          description={
            apple === "checking"
              ? gt`Checking…`
              : apple === null
                ? appleSpeechNeedsNewerSystem()
                  ? gt`Needs iOS 26`
                  : gt`Not available on this device`
                : gt`Built into iOS, in many languages.`
          }
          selected={method === "apple-speech" && apple !== null}
          disabled={apple === null}
          onPress={() => setDeviceVoiceModel(null)}
        />
        <ParakeetRows
          state={parakeet}
          selected={parakeetSelected}
          onDownload={() =>
            Dialog.confirm({
              title: gt`Download ${{ model: PARAKEET }}?`,
              message: gt`About 480 MB. Keep ${{ product: "mTalk" }} open until it finishes; it then runs on this device without a connection.`,
              confirmText: gt({ context: "verb" })`Download`,
              onConfirm: startDownload,
            })
          }
          onRemove={confirmRemove}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`${{ model: PARAKEET }} transcribes 25 European languages on this device, and audio never leaves it. Use ${{ engine: APPLE_SPEECH }} for other languages.`}
      </Text>
    </>
  );
}

function ParakeetRows(props: {
  readonly state: ParakeetState;
  readonly selected: boolean;
  readonly onDownload: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const { state } = props;
  switch (state.status) {
    case "unsupported":
      return (
        <ListChoiceRow
          label={PARAKEET}
          description={gt`Needs a newer device`}
          selected={false}
          separated
          disabled
          onPress={() => {}}
        />
      );
    case "not-downloaded":
      return (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="tray.and.arrow.down"
            label={PARAKEET}
            description={gt`About 480 MB · Tap to download`}
            onPress={props.onDownload}
          />
        </View>
      );
    case "downloading":
    case "preparing":
      return <ParakeetProgressRow state={state} />;
    case "incomplete":
      return (
        <>
          <View className="border-t border-border-subtle">
            <ListActionRow
              icon="arrow.clockwise"
              label={PARAKEET}
              description={gt`Download incomplete · Tap to resume`}
              onPress={startDownload}
            />
          </View>
          <View className="border-t border-border-subtle">
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Remove download`}
              onPress={props.onRemove}
            />
          </View>
        </>
      );
    case "ready":
      return (
        <>
          <ListChoiceRow
            label={PARAKEET}
            description={
              state.computeUnits === "cpu"
                ? gt`Downloaded · Runs slower on this device`
                : gt`Downloaded · Runs on this device`
            }
            selected={props.selected}
            separated
            onPress={() => setDeviceVoiceModel(PARAKEET_V3_MODEL_ID)}
          />
          <View className="border-t border-border-subtle">
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Remove ${{ model: PARAKEET }}`}
              onPress={props.onRemove}
            />
          </View>
        </>
      );
  }
}

function ParakeetProgressRow(props: { readonly state: ParakeetState }) {
  const gt = useGT();
  // Preparing can't be interrupted natively, so a cancel may take a while to land; say so at once.
  const [cancelling, setCancelling] = useState(false);
  const percent =
    props.state.status === "downloading"
      ? Math.round((props.state.progress ?? 0) * 100)
      : undefined;
  return (
    <View className="border-t border-border-subtle">
      <ListActionRow
        icon="xmark"
        label={PARAKEET}
        description={
          cancelling
            ? gt`Cancelling…`
            : percent === undefined
              ? gt`Preparing… · Tap to cancel`
              : gt`${{ percent }}% downloaded · Tap to cancel`
        }
        disabled={cancelling}
        onPress={() => {
          setCancelling(true);
          void parakeetModel?.cancelDownload();
        }}
      />
      <Progress
        className="bg-grouped-card px-4 pb-3"
        percent={percent}
        label={gt`${{ model: PARAKEET }} download progress`}
      />
    </View>
  );
}
