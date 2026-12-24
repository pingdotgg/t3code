import { useEnvironmentSymbol } from "../../components/EnvironmentMachineSymbol";
import { ReadAloudSection } from "./ReadAloudSection";
import { type M, msg, useGT, useMessages, type Msg } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { THIS_DEVICE, voiceDestinationMenu } from "@t3tools/client-runtime/voice-destination-menu";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";
import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { Linking, Platform, useWindowDimensions, View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { type AppSymbolName } from "../../components/ui/AppSymbol";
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
import { ListRow } from "../../components/ui/ListRow";
import * as Dialog from "../../components/ui/Dialog";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import {
  chooseVoiceDestination,
  voiceDestinationEnvironmentsAtom,
  voiceGrantAtom,
  hasEnvironmentVoiceCapture,
} from "../voice-input/voiceDestination";
import { EnvironmentVoiceStatus, LocalModelChoice, SpeechEngineSection } from "./VoiceModelSection";
import {
  SharedDictionarySection,
  VoiceCleanupSection,
  VoiceRecognitionSection,
  VoiceTextSection,
} from "./VoiceRecognitionSections";
import { TestMicrophoneRow, TestModelRow } from "./VoiceTests";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { CloudVoiceChoice, CloudVoiceSheet, CloudVoiceStatus } from "./CloudVoiceSection";
import type { VoiceGrant } from "../voice-input/voiceGrantStorage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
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
    rowDescription: msg("Headsets and USB microphones"),
    icon: "cable.connector",
  },
  bluetooth: {
    label: msg("Bluetooth"),
    row: msg("Other Bluetooth"),
    rowDescription:
      Platform.OS === "android"
        ? msg("Earbuds, headsets and cars")
        : msg("AirPods, headsets and cars"),
    icon: "headphones",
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

/** What this phone would need to transcribe by itself. */
const DEVICE_REQUIREMENT =
  Platform.OS === "android"
    ? msg("Needs Android 12 and Google speech services")
    : msg("Needs iOS 26 and a supported language");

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

/** Where dictation is transcribed: the current choice, and a menu to pick another. */
function TranscribeOnRow(props: {
  readonly selected: EnvironmentId | null;
  /** Called instead of a local grant when the environment only offers cloud transcription. */
  readonly onCloudOnly: (environmentId: EnvironmentId | null) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const transcriber = useAtomValue(localVoiceTranscriberAtom);
  const candidates = useAtomValue(voiceDestinationEnvironmentsAtom);
  const environments = hasEnvironmentVoiceCapture ? candidates : [];
  const { value, items } = voiceDestinationMenu(
    {
      deviceProblem: transcriber === null ? m(DEVICE_REQUIREMENT) : null,
      deviceChecking: transcriber === "checking",
      selected: props.selected,
      environments,
    },
    m,
  );
  const symbolOf = useEnvironmentSymbol();
  const choose = (id: string) => {
    if (id === (props.selected ?? THIS_DEVICE)) return;
    const environment = environments.find(({ environmentId }) => environmentId === id);
    if (environment === undefined) {
      props.onCloudOnly(null);
      saveDestination(null, m);
      return;
    }
    const { environmentId, label, local } = environment;
    if (!local) return props.onCloudOnly(environmentId);
    void Dialog.confirm({
      title: gt`Send microphone audio to ${{ environment: label }}?`,
      message: gt`It transcribes your recordings. You can switch back at any time.`,
      confirmText: gt`Use environment`,
      onConfirm: () => {
        props.onCloudOnly(null);
        saveDestination(environmentId, m);
      },
    });
  };
  return (
    <SettingsSelectRow
      label={gt`Transcribe on`}
      value={value}
      actions={items.map(({ id, title, machine, subtitle, selected, disabled }) => ({
        id,
        title,
        image: machine === null ? "iphone" : ENVIRONMENT_MACHINE_SYMBOLS[machine],
        subtitle,
        image: id === THIS_DEVICE ? "iphone" : symbolOf(id),
        state: selected ? ("on" as const) : ("off" as const),
        ...(disabled ? { attributes: { disabled: true } } : {}),
      }))}
      onSelect={choose}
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
        {destination?.kind === "environment" ? <TestModelRow environmentId={id} /> : null}
      </SettingsSection>
      <SpeechEngineSection environmentId={id} label={environment.label} />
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
  const { environments } = useEnvironments();
  const grantEnvironment = grant
    ? environments.find(
        (environment) => environment.environmentId === grant.destination.environmentId,
      )
    : undefined;
  return { grant, environments, grantEnvironment };
}

export function SettingsVoiceRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const { grant, environments, grantEnvironment } = useGrantEnvironment();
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
  // This phone needs no status: the menu says when it can't transcribe.
  const status =
    !destination || !hasEnvironmentVoiceCapture || !grantEnvironment ? null : destination.kind ===
      "cloud" ? (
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
            disabled={!AsyncResult.isSuccess(preferences)}
            onValueChange={(dictationEnabled) => void savePreferences({ dictationEnabled })}
          />
          <TranscribeOnRow
            selected={sheetEnvironment?.environmentId ?? destination?.environmentId ?? null}
            onCloudOnly={setCloudSheet}
          />
        </SettingsSection>
        {status ? <SettingsSection>{status}</SettingsSection> : null}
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
            footer={permission === "denied" ? gt`Microphone access is off.` : undefined}
          >
            <SettingsActionRow
              icon="mic"
              label={permission === "ask" ? gt`Allow microphone access` : gt`Open Settings`}
              onPress={permission === "ask" ? requestPermission : () => void Linking.openSettings()}
            />
          </SettingsSection>
        ) : null}
        <VoiceTextSection destination={destination} />
        {hasEnvironmentVoiceCapture ? (
          <SettingsSection>
            <SettingsSwitchRow
              label={gt`Raw audio`}
              subtitle={gt`Sends the recording, not its text.`}
              value={
                AsyncResult.isSuccess(preferences) && preferences.value.rawAudioEnabled === true
              }
              disabled={!AsyncResult.isSuccess(preferences)}
              onValueChange={(rawAudioEnabled) => void savePreferences({ rawAudioEnabled })}
            />
          </SettingsSection>
        ) : null}
        <SettingsSection>
          <ListRow
            icon="slider.horizontal.3"
            label={gt`Advanced`}
            description={gt`Models, microphones, read aloud`}
            onPress={() => navigation.navigate("SettingsVoiceAdvanced")}
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}

export function SettingsVoiceAdvancedRouteScreen() {
  const gt = useGT();
  const { grant, grantEnvironment } = useGrantEnvironment();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const ready = AsyncResult.isSuccess(preferencesResult);
  const environmentMenu = useSettingsEnvironmentMenu();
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
    <SettingsScreen title={gt`Advanced`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!hasEnvironmentVoiceCapture ? null : grantEnvironment ? (
          <EnvironmentMethodSections environment={grantEnvironment} grant={grant} />
        ) : null}
        <VoiceRecognitionSection destination={grant?.destination} />
        <VoiceCleanupSection />
        <SharedDictionarySection />
        <SettingsSection
          title={gt`Microphones`}
          footer={gt`Uses the first connected one. Swipe left on a named one to forget it.`}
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
          <TestMicrophoneRow />
        </SettingsSection>
        <ReadAloudSection />
      </ScrollView>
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
