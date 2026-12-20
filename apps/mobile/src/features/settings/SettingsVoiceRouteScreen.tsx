import { ReadAloudSection } from "./ReadAloudSection";
import { type M, msg, useGT, useMessages, type Msg } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";
import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { Linking, Platform, useWindowDimensions, View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import {
  isMicrophoneDevice,
  type MicrophoneEntry,
  type MicrophoneKind,
  microphoneEntryKey,
} from "../../lib/microphonePriority";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import * as Dialog from "../../components/ui/Dialog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import {
  chooseVoiceDestination,
  cloudVoiceConnectionAtom,
  voiceConnectionAtom,
  voiceGrantAtom,
  hasEnvironmentVoiceCapture,
} from "../voice-input/voiceDestination";
import { EnvironmentVoiceStatus, LocalModelChoice, VoiceStatusRow } from "./VoiceModelSection";
import { CloudVoiceChoice, CloudVoiceSheet, CloudVoiceStatus } from "./CloudVoiceSection";
import type { VoiceGrant } from "../voice-input/voiceGrantStorage";
import {
  DEFAULT_VOICE_MODE_PAUSE_MS,
  VOICE_MODE_PAUSE_OPTIONS_MS,
  type EnvironmentId,
} from "@t3tools/contracts";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  deviceMicrophoneOrder,
  localVoiceTranscriberAtom,
} from "../voice-input/VoiceInputProvider";

type MicrophonePermission = "checking" | "granted" | "ask" | "denied";

function toMicrophonePermission(response: {
  readonly granted: boolean;
  readonly canAskAgain: boolean;
}): MicrophonePermission {
  return response.granted ? "granted" : response.canAskAgain ? "ask" : "denied";
}

const readMicrophonePermission = () =>
  getRecordingPermissionsAsync().then(toMicrophonePermission, (): MicrophonePermission => "ask");

const microphonePermissionAtom = makePermissionStatusAtom<MicrophonePermission>({
  label: "mobile:microphone-permission",
  initial: "checking",
  read: readMicrophonePermission,
});

function useMicrophonePermission() {
  const permission = useAtomValue(microphonePermissionAtom);
  const setPermission = useAtomSet(microphonePermissionAtom);
  const request = () =>
    void requestRecordingPermissionsAsync()
      .then(toMicrophonePermission, readMicrophonePermission)
      .then(setPermission);
  return { permission, request };
}

const KINDS: Record<
  MicrophoneKind,
  {
    readonly label: string | Msg;
    readonly row: string;
    readonly rowDescription: string;
    readonly icon: AppSymbolName;
  }
> = {
  wired: {
    label: msg({ context: "microphone connection type" })`Wired`,
    row: msg("Other wired"),
    rowDescription: msg("Headsets and USB microphones not listed here"),
    icon: "cable.connector",
  },
  bluetooth: {
    label: msg("Bluetooth"),
    row: msg("Other Bluetooth"),
    rowDescription:
      Platform.OS === "android"
        ? msg("Earbuds, headsets, and cars, including Android Auto, not listed here")
        : msg("AirPods, headsets, and cars not listed here"),
    icon: "waveform",
  },
  builtIn: {
    label: msg({ context: "microphone connection type" })`Built-in`,
    row: msg("Built-in microphone"),
    rowDescription: msg("The microphone on this device"),
    icon: "iphone",
  },
  carPlay: {
    label: "CarPlay",
    row: "CarPlay",
    rowDescription: msg("The car’s microphone"),
    icon: "car",
  },
};

const UNAVAILABLE_EXPLANATION =
  Platform.OS === "android"
    ? msg(
        "Dictation on this device needs Android 12 or later and Google speech services that support your language. Your keyboard’s voice typing is separate.",
      )
    : msg(
        "Dictation on this device needs iOS 26 or later, a supported device, and a supported language. Your keyboard’s dictation is separate.",
      );

function saveDestination(id: EnvironmentId | null, m: M) {
  try {
    chooseVoiceDestination(id);
  } catch {
    Dialog.alert(
      m(msg("Could not save transcription choice")),
      m(
        msg(
          "Dictation on an environment is off for this session. Save again before closing the app, or your previous choice may return when it restarts.",
        ),
      ),
    );
  }
}

function EnvironmentChoice({
  environment,
  selected,
  onCloudOnly,
}: {
  environment: EnvironmentPresentation;
  selected: boolean;
  /** Called instead of a local grant when the environment only offers cloud transcription. */
  onCloudOnly: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const local = useAtomValue(voiceConnectionAtom(environment.environmentId)) !== null;
  const cloud = useAtomValue(cloudVoiceConnectionAtom(environment.environmentId)) !== null;
  const usable = local || cloud;
  return (
    <ListChoiceRow
      label={environment.label}
      selected={selected}
      disabled={!usable}
      description={
        environment.connection.phase !== "connected"
          ? gt`Not connected`
          : !usable
            ? gt`Transcription unavailable`
            : (environment.displayUrl ?? gt`Send finished recordings to this environment.`)
      }
      separated
      onPress={() => {
        if (selected) return;
        if (!local) return onCloudOnly();
        Dialog.confirm({
          title: gt`Send microphone audio to ${{ environment: environment.label }}?`,
          message: gt`Finished recordings will be sent to ${{ destination: environment.displayUrl ?? environment.label }} for transcription. You can switch back to This device at any time.`,
          confirmText: gt`Use environment`,
          onConfirm: () => saveDestination(environment.environmentId, m),
        });
      }}
    />
  );
}

/** Where the chosen environment's models and cloud provider are managed. */
function EnvironmentMethodSections({
  environment,
  grant,
}: {
  environment: EnvironmentPresentation;
  grant: VoiceGrant | null;
}) {
  const m = useMessages();
  const gt = useGT();
  const [cloudOpen, setCloudOpen] = useState(false);
  const id = environment.environmentId;
  const destination = grant?.destination.environmentId === id ? grant.destination : null;
  const cloudCapable =
    environment.serverConfig?.environment.capabilities.cloudVoiceTranscription === true ||
    destination?.kind === "cloud";
  return (
    <>
      <SettingsSection title={gt`Models`}>
        <LocalModelChoice
          environmentId={id}
          label={environment.label}
          selected={destination?.kind === "environment"}
          // The user already agreed to send audio to this environment.
          onSelect={() => saveDestination(id, m)}
        />
      </SettingsSection>
      {cloudCapable ? (
        <SettingsSection title={gt`Cloud provider`}>
          <CloudVoiceChoice
            environment={environment}
            active={destination?.kind === "cloud" ? destination : null}
            open={cloudOpen}
            onOpenChange={setCloudOpen}
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

function useGrantEnvironment() {
  const grant = useAtomValue(voiceGrantAtom);
  const { environments, isReady } = useEnvironments();
  const grantEnvironment = grant
    ? environments.find(
        (environment) => environment.environmentId === grant.destination.environmentId,
      )
    : undefined;
  return { grant, environments, isReady, grantEnvironment };
}

export function SettingsVoiceRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const transcriber = useAtomValue(localVoiceTranscriberAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const { grant, environments, isReady, grantEnvironment } = useGrantEnvironment();
  // An environment whose cloud sheet is open; it may not hold the grant yet.
  const [cloudSheet, setCloudSheet] = useState<EnvironmentId | null>(null);
  // A sheet whose environment lost cloud transcription is gone, so its pending choice is too.
  const sheetEnvironment = environments.find(
    (environment) =>
      environment.environmentId === cloudSheet &&
      environment.serverConfig?.environment.capabilities.cloudVoiceTranscription === true,
  );
  const insets = useSafeAreaInsets();
  const { permission, request: requestPermission } = useMicrophonePermission();
  const destination = grant?.destination;
  const status = !destination ? (
    <VoiceStatusRow
      label={gt`On-device transcription`}
      description={
        transcriber === "checking"
          ? gt`Checking…`
          : transcriber === null
            ? gt`Not available on this device`
            : gt`Ready`
      }
    />
  ) : !hasEnvironmentVoiceCapture || !grantEnvironment ? null : destination.kind === "cloud" ? (
    <CloudVoiceStatus environment={grantEnvironment} active={destination} />
  ) : (
    <EnvironmentVoiceStatus
      key={grantEnvironment.environmentId}
      environmentId={grantEnvironment.environmentId}
      label={grantEnvironment.label}
    />
  );

  return (
    <SettingsScreen title={gt`Voice`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <SettingsSwitchRow
            label={gt`Enable dictation`}
            value={
              !AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled !== false
            }
            disabled={!AsyncResult.isSuccess(preferences) || preferences.waiting}
            onValueChange={(dictationEnabled) => void savePreferences({ dictationEnabled })}
          />
        </SettingsSection>
        <SettingsSection title={gt`Transcribe on`}>
          <ListChoiceRow
            label={gt`This device`}
            description={gt`Audio stays on this device and is transcribed here.`}
            selected={!grant && !sheetEnvironment}
            onPress={() => {
              setCloudSheet(null);
              saveDestination(null, m);
            }}
          />
          {hasEnvironmentVoiceCapture &&
            environments.map((environment) => (
              <EnvironmentChoice
                key={environment.environmentId}
                environment={environment}
                selected={
                  sheetEnvironment
                    ? sheetEnvironment.environmentId === environment.environmentId
                    : grant?.destination.environmentId === environment.environmentId
                }
                onCloudOnly={() => setCloudSheet(environment.environmentId)}
              />
            ))}
          {isReady && grant && !grantEnvironment ? (
            <ListChoiceRow
              label={gt`Previously selected environment`}
              description={gt`No longer paired`}
              separated
              selected
              disabled
              onPress={() => {}}
            />
          ) : null}
        </SettingsSection>
        {status ? (
          <SettingsSection
            footer={!grant && transcriber === null ? m(UNAVAILABLE_EXPLANATION) : undefined}
          >
            {status}
          </SettingsSection>
        ) : null}
        {sheetEnvironment ? (
          <CloudVoiceSheet
            environment={sheetEnvironment}
            active={
              destination?.kind === "cloud" &&
              destination.environmentId === sheetEnvironment.environmentId
                ? destination
                : null
            }
            onClose={() => setCloudSheet(null)}
          />
        ) : null}
        {permission === "ask" || permission === "denied" ? (
          <SettingsSection
            title={gt`Microphone access`}
            footer={
              permission === "ask"
                ? gt`Allow microphone access to record and to see your microphones.`
                : gt`Turn on microphone access for ${{ product: "T3 Code" }} in Settings to use voice input.`
            }
          >
            <SettingsActionRow
              icon="mic"
              label={permission === "ask" ? gt`Allow microphone access` : gt`Open Settings`}
              onPress={permission === "ask" ? requestPermission : () => void Linking.openSettings()}
            />
          </SettingsSection>
        ) : null}
        {hasEnvironmentVoiceCapture ? (
          <SettingsSection>
            <SettingsSwitchRow
              label={gt`Raw audio`}
              subtitle={gt`Attach a recording instead of transcribing it when the model supports audio.`}
              value={
                AsyncResult.isSuccess(preferences) && preferences.value.rawAudioEnabled === true
              }
              disabled={!AsyncResult.isSuccess(preferences) || preferences.waiting}
              onValueChange={(rawAudioEnabled) => void savePreferences({ rawAudioEnabled })}
            />
          </SettingsSection>
        ) : null}
        <SettingsSection>
          <ListRow
            icon="slider.horizontal.3"
            label={gt`Advanced`}
            description={gt`Models, cloud providers, microphones, and read aloud`}
            onPress={() => navigation.navigate("SettingsVoiceAdvanced")}
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}

export function SettingsVoiceAdvancedRouteScreen() {
  const gt = useGT();
  const pauseFormat = new Intl.NumberFormat(useFormattingLocale());
  const { grant, environments, grantEnvironment } = useGrantEnvironment();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [pauseSheetOpen, setPauseSheetOpen] = useState(false);
  const ready = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const entries = deviceMicrophoneOrder(
    AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value.microphones : undefined,
  );
  const [drag, setDrag] = useState<{ readonly key: string; readonly translation: number } | null>(
    null,
  );
  const [rowHeight, setRowHeight] = useState(0);
  // Each drop remounts the rows so the new order and the cleared offsets land in one frame.
  const [drops, setDrops] = useState(0);

  // Transforms apply to the stored order, so a device recorded meanwhile is kept.
  const move = (key: string, steps: number) => {
    void savePreferences({
      transform: (current) => {
        const next = [...deviceMicrophoneOrder(current.microphones)];
        const from = next.findIndex((entry) => microphoneEntryKey(entry) === key);
        const to = Math.min(next.length - 1, Math.max(0, from + steps));
        if (from === -1 || from === to) return {};
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved!);
        return { microphones: next };
      },
    });
  };
  const forget = (key: string) => {
    void savePreferences({
      transform: (current) => ({
        microphones: deviceMicrophoneOrder(current.microphones).filter(
          (entry) => microphoneEntryKey(entry) !== key,
        ),
      }),
    });
  };
  const dropSteps = (from: number, translation: number) =>
    rowHeight === 0
      ? 0
      : Math.min(entries.length - 1, Math.max(0, from + Math.round(translation / rowHeight))) -
        from;

  const dragFrom =
    drag === null ? -1 : entries.findIndex((entry) => microphoneEntryKey(entry) === drag.key);
  const dragTo = drag === null ? -1 : dragFrom + dropSteps(dragFrom, drag.translation);

  return (
    <SettingsScreen title={gt`Advanced`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!hasEnvironmentVoiceCapture ? null : grantEnvironment ? (
          <EnvironmentMethodSections environment={grantEnvironment} grant={grant} />
        ) : environments.length > 0 ? (
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Choose an environment under Transcribe on to manage its models and cloud provider.`}
          </Text>
        ) : null}
        <SettingsSection
          title={gt`Microphones`}
          footer={
            Platform.OS === "android"
              ? gt`Voice input uses the first connected microphone in this list. A wired or Bluetooth microphone is added by name the first time you dictate with it connected; until then it falls under Other. Swipe left on a named microphone to forget it. Android may still use a different microphone if the preferred one can’t be routed.`
              : gt`Voice input uses the first connected microphone in this list. A wired or Bluetooth microphone is added by name the first time you dictate with it connected; until then it falls under Other. Swipe left on a named microphone to forget it.`
          }
        >
          {entries.map((entry, index) => {
            const key = microphoneEntryKey(entry);
            const shift =
              dragFrom === -1 || index === dragFrom
                ? 0
                : dragFrom < dragTo && index > dragFrom && index <= dragTo
                  ? -rowHeight
                  : dragFrom > dragTo && index < dragFrom && index >= dragTo
                    ? rowHeight
                    : 0;
            return (
              <MicrophoneRow
                key={`${key}:${drops}`}
                entry={entry}
                position={index + 1}
                count={entries.length}
                reorderable={ready}
                offset={index === dragFrom ? (drag?.translation ?? 0) : shift}
                lifted={index === dragFrom}
                onHeight={setRowHeight}
                onDragStart={() => setDrag({ key, translation: 0 })}
                onDragMove={(translation) => setDrag({ key, translation })}
                onDragEnd={(translation, cancelled) => {
                  setDrag(null);
                  setDrops((count) => count + 1);
                  if (!cancelled) move(key, dropSteps(index, translation));
                }}
                onStep={(direction) => move(key, direction === "up" ? -1 : 1)}
                onForget={isMicrophoneDevice(entry) ? () => forget(key) : undefined}
              />
            );
          })}
        </SettingsSection>
        <ReadAloudSection />
        {AsyncResult.isSuccess(preferencesResult) &&
        preferencesResult.value.voiceModeLabsEnabled === true ? (
          <SettingsSection title={gt`Voice Mode`}>
            <SettingsSwitchRow
              label={gt`Voice Mode`}
              subtitle={gt`Adds a waveform button beside the mic. Each message you speak is sent, and its reply is read aloud. Uses your transcription and Read aloud settings.`}
              value={preferencesResult.value.voiceModeEnabled === true}
              disabled={!ready}
              onValueChange={(voiceModeEnabled) => void savePreferences({ voiceModeEnabled })}
            />
            {preferencesResult.value.voiceModeEnabled === true ? (
              <SettingsActionRow
                label={gt`Pause before sending`}
                description={gt`How long to wait after you stop speaking before sending your message.`}
                detail={gt`${{
                  seconds: pauseFormat.format(
                    (preferencesResult.value.voiceModePauseMs ?? DEFAULT_VOICE_MODE_PAUSE_MS) /
                      1_000,
                  ),
                }} s`}
                disabled={!ready}
                onPress={() => setPauseSheetOpen(true)}
              />
            ) : null}
          </SettingsSection>
        ) : null}
      </ScrollView>
      {pauseSheetOpen ? (
        <Sheet onClose={() => setPauseSheetOpen(false)} title={gt`Pause before sending`}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="gap-3 px-5 pt-2 pb-8"
          >
            <ListSection>
              {VOICE_MODE_PAUSE_OPTIONS_MS.map((ms) => {
                const current = AsyncResult.isSuccess(preferencesResult)
                  ? (preferencesResult.value.voiceModePauseMs ?? DEFAULT_VOICE_MODE_PAUSE_MS)
                  : DEFAULT_VOICE_MODE_PAUSE_MS;
                return (
                  <ListChoiceRow
                    key={ms}
                    label={gt`${{ seconds: pauseFormat.format(ms / 1_000) }} s`}
                    selected={current === ms}
                    onPress={() => {
                      void savePreferences({ voiceModePauseMs: ms });
                      setPauseSheetOpen(false);
                    }}
                  />
                );
              })}
            </ListSection>
          </ScrollView>
        </Sheet>
      ) : null}
    </SettingsScreen>
  );
}

function MicrophoneRow(props: {
  readonly entry: MicrophoneEntry;
  readonly position: number;
  readonly count: number;
  readonly reorderable: boolean;
  readonly offset: number;
  readonly lifted: boolean;
  readonly onHeight: (height: number) => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (translation: number) => void;
  readonly onDragEnd: (translation: number, cancelled: boolean) => void;
  readonly onStep: (direction: "up" | "down") => void;
  readonly onForget: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { lifted, offset, entry, onForget } = props;
  const kind = KINDS[entry.kind];
  const title = isMicrophoneDevice(entry) ? entry.name : m(kind.row);
  const { width: windowWidth } = useWindowDimensions();
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: lifted
          ? offset
          : withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
    ],
    zIndex: lifted ? 1 : 0,
  }));
  const row = (
    // Opaque so the swipe actions stay hidden until the row slides over them.
    <View className="flex-row items-center bg-grouped-card">
      <View
        accessible
        accessibilityLabel={gt`${{ title }}, ${{ kind: m(kind.label) }}, ${{ position: props.position }} of ${{ count: props.count }}`}
        accessibilityActions={
          onForget
            ? [{ name: "forget", label: gt({ context: "verb, forget a microphone" })`Forget` }]
            : undefined
        }
        onAccessibilityAction={({ nativeEvent }) => {
          if (nativeEvent.actionName === "forget") onForget?.();
        }}
        className="min-w-0 flex-1"
      >
        <ListRowLayout
          icon={kind.icon}
          label={title}
          description={isMicrophoneDevice(entry) ? m(kind.label) : m(kind.rowDescription)}
        />
      </View>
      {props.reorderable ? (
        <SettingsDragHandle
          title={title}
          canMoveUp={props.position > 1}
          canMoveDown={props.position < props.count}
          onStart={props.onDragStart}
          onMove={props.onDragMove}
          onEnd={props.onDragEnd}
          onStep={props.onStep}
        />
      ) : null}
    </View>
  );
  return (
    <Reanimated.View
      style={style}
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      className={cn(
        props.position > 1 && !lifted && "border-t border-border-subtle",
        lifted && "bg-grouped-card shadow-md",
      )}
    >
      {onForget ? (
        <ThreadSwipeable
          backgroundColor="transparent"
          fullSwipeAction="primary"
          fullSwipeWidth={windowWidth - 40}
          onDelete={onForget}
          primaryAction={{
            accessibilityLabel: gt`Forget ${{ title }}`,
            destructive: true,
            icon: "trash",
            label: gt({ context: "verb, forget a microphone" })`Forget`,
            onPress: onForget,
          }}
          secondaryAction={null}
          threadKey={`microphone:${microphoneEntryKey(entry)}`}
          threadTitle={title}
        >
          {() => row}
        </ThreadSwipeable>
      ) : (
        row
      )}
    </Reanimated.View>
  );
}
