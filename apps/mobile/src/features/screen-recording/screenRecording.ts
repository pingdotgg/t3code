import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { requestRecordingPermissionsAsync } from "expo-audio";
import { getMessages, msg } from "gt-react-native";
import { PermissionsAndroid, Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import {
  createComposerFileAttachment,
  removePersistedComposerAttachmentFile,
  removeTemporaryCapture,
} from "../../lib/composerImages";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import {
  screenRecorder,
  type FinishedScreenRecording,
  type ScreenRecordingState,
} from "../../native/screenRecording";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  appendComposerDraftAttachments,
  composerDraftsLoadedAtom,
  ensureComposerDraftsLoaded,
} from "../../state/use-composer-drafts";

export interface ScreenRecordingStatus {
  readonly recording: boolean;
  /** The draft the finished recording is attached to. */
  readonly draftKey: string | null;
}

export const screenRecordingAtom = Atom.make<ScreenRecordingStatus>({
  recording: false,
  draftKey: null,
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:screen-recording"));

export const supportsScreenRecording = screenRecorder !== null;

function sync(state: ScreenRecordingState) {
  appAtomRegistry.set(screenRecordingAtom, {
    recording: state.recording,
    draftKey: state.token,
  });
}

/**
 * Asks for the floating button, microphone and notification permissions, then records the
 * screen until stopped. The finished video is attached to `draftKey`, wherever the user is then.
 */
export async function recordScreenIntoDraft(input: {
  readonly draftKey: string;
  readonly maxBytes: number;
}): Promise<void> {
  const native = screenRecorder;
  if (!native) return;
  const m = await getMessages();
  if (!native.canDrawOverlays()) {
    const choice = await askForOverlay();
    if (choice === "settings") native.openOverlaySettings();
    if (choice !== "record") return;
  }
  const endHandoff = beginForegroundHandoff();
  try {
    // A denied microphone records video only; denied notifications still record.
    await requestRecordingPermissionsAsync();
    if (Platform.OS === "android" && Number(Platform.Version) >= 33) {
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    }
    sync(
      await native.start({
        token: input.draftKey,
        maxBytes: input.maxBytes,
        channelName: m(msg("Screen recording")),
        title: m(msg("Recording your screen")),
        stopLabel: m(msg("Stop recording")),
      }),
    );
  } catch (error) {
    if (!isCancelled(error)) {
      Dialog.alert(
        m(msg("Could not record screen")),
        errorDisplayMessage(error, m) ?? m(msg("Try again.")),
      );
    }
  } finally {
    endHandoff();
  }
}

async function askForOverlay(): Promise<"settings" | "record" | "cancel"> {
  const m = await getMessages();
  return new Promise((resolve) => {
    Dialog.alert(
      m(msg("Show a Stop button over other apps?")),
      m(
        msg(
          "Allow T3 Code to display over other apps to get a floating Stop button while you record. You can always stop from the notification or the composer.",
        ),
      ),
      [
        { text: m(msg("Cancel")), style: "cancel", onPress: () => resolve("cancel") },
        { text: m(msg("Record Without It")), onPress: () => resolve("record") },
        { text: m(msg("Open Settings")), onPress: () => resolve("settings") },
      ],
      { cancelable: true, onDismiss: () => resolve("cancel") },
    );
  });
}

function isCancelled(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "code" in error && error.code === "cancelled"
  );
}

export async function stopScreenRecording(): Promise<void> {
  await screenRecorder?.stop();
}

/** Registers once at app start and picks up a recording that finished while JS was reloading. */
export function installScreenRecording(): () => void {
  const native = screenRecorder;
  if (!native) return () => {};
  const subscription = native.addListener("onStateChange", (state) => {
    sync(state);
    void collectFinishedRecording();
  });
  sync(native.getState());
  void collectFinishedRecording();
  return () => subscription.remove();
}

async function collectFinishedRecording() {
  const finished = screenRecorder?.takeFinishedRecording();
  if (!finished) return;
  const m = await getMessages();
  if ("error" in finished) {
    Dialog.alert(
      m(msg("Could not attach screen recording")),
      m(msg("Nothing was recorded. Try again.")),
    );
    return;
  }
  try {
    await attachRecording(finished);
  } catch (error) {
    Dialog.alert(
      m(msg("Could not attach screen recording")),
      errorDisplayMessage(error, m) ?? m(msg("Try again.")),
    );
  } finally {
    await removeTemporaryCapture(finished.uri);
  }
}

async function attachRecording(finished: Extract<FinishedScreenRecording, { uri: string }>) {
  // Appending before persisted drafts merge in would replace the saved draft for this key.
  await whenComposerDraftsLoaded();
  const attachment = await createComposerFileAttachment({
    uri: finished.uri,
    name: recordingFileName(new Date(Date.now() - finished.durationMs)),
    mimeType: "video/mp4",
    sizeBytes: finished.sizeBytes,
    maxBytes: finished.maxBytes,
  });
  const rejected = appendComposerDraftAttachments(finished.token, [attachment], {
    appendReference: true,
  });
  const m = await getMessages();
  if (rejected) {
    await removePersistedComposerAttachmentFile(attachment.fileUri);
    Dialog.alert(
      m(msg("Could not attach screen recording")),
      m(
        msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
      ),
    );
  } else if (finished.reason === "limit") {
    Dialog.alert(
      m(msg("Screen recording stopped")),
      m(msg("The recording reached the attachment size limit. What was recorded is attached.")),
    );
  }
}

function whenComposerDraftsLoaded(): Promise<void> {
  ensureComposerDraftsLoaded();
  if (appAtomRegistry.get(composerDraftsLoadedAtom)) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = appAtomRegistry.subscribe(composerDraftsLoadedAtom, (loaded) => {
      if (!loaded) return;
      unsubscribe();
      resolve();
    });
  });
}

function recordingFileName(start: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${start.getFullYear()}${pad(start.getMonth() + 1)}${pad(start.getDate())}`;
  const time = `${pad(start.getHours())}${pad(start.getMinutes())}${pad(start.getSeconds())}`;
  return `screen-recording-${date}-${time}.mp4`;
}
