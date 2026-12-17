import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react-native";
import { AppState } from "react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import {
  isMicrophoneDevice,
  microphoneEntryKey,
  microphoneOrder,
  type MicrophoneEntry,
} from "../../lib/microphonePriority";
import { recordingSilenceModule, type SilentInput } from "../../native/recordingSilence";
import { saveMobilePreferences } from "../../state/preferences";
import type { VoiceInputSession } from "./voiceInputSession";

export type RecordingSilenceNotice =
  | {
      readonly kind: "silent";
      readonly reason: "blocked" | "no-sound";
      readonly input: SilentInput | null;
    }
  | { readonly kind: "switched"; readonly from: SilentInput; readonly missingSeconds: number }
  | { readonly kind: "recovered"; readonly missingSeconds: number };

const INFO_NOTICE_MS = 10_000;

let notice: RecordingSilenceNotice | null = null;
let expiry: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
let acknowledge: () => void = () => {};

function setNotice(next: RecordingSilenceNotice | null): void {
  clearTimeout(expiry);
  expiry = undefined;
  notice = next;
  if (AppState.currentState === "active") expireInfoNotice();
  for (const listener of listeners) listener();
}

/** A recovery notice leaves after a while on screen, so it stops covering the header; a warning stays. */
function expireInfoNotice(): void {
  const current = notice;
  if (!current || current.kind === "silent" || expiry !== undefined) return;
  expiry = setTimeout(() => {
    expiry = undefined;
    if (notice === current) setNotice(null);
  }, INFO_NOTICE_MS);
}

export function subscribeRecordingSilence(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getRecordingSilenceNotice(): RecordingSilenceNotice | null {
  return notice;
}

/** Hides the notice and stops the repeating vibration; the watch keeps listening. */
export function dismissRecordingSilence(): void {
  setNotice(null);
  acknowledge();
}

/** Moves a microphone that recorded silence below the built-in one, where Settings shows it. */
export function demoteMicrophone(
  order: ReadonlyArray<MicrophoneEntry>,
  uid: string,
): ReadonlyArray<MicrophoneEntry> {
  const index = order.findIndex((entry) => isMicrophoneDevice(entry) && entry.uid === uid);
  const builtIn = order.findIndex((entry) => microphoneEntryKey(entry) === "kind:builtIn");
  const moved = order[index];
  if (!moved || builtIn === -1 || index > builtIn) return order;
  const next = order.filter((_, position) => position !== index);
  next.splice(builtIn, 0, moved);
  return next;
}

function demote(registry: AtomRegistry.AtomRegistry, uid: string): void {
  void runAtomCommand(registry, saveMobilePreferences, {
    transform: (current) => ({
      microphones: demoteMicrophone(microphoneOrder(current.microphones, "android"), uid),
    }),
  });
}

const seconds = (ms: number) => Math.max(1, Math.round(ms / 1000));

export function describeRecordingSilence(
  current: RecordingSilenceNotice,
  resolve: MessageResolver = m,
): { readonly title: string; readonly text: string } {
  switch (current.kind) {
    case "silent": {
      const title = resolve(msg("Your recording has no sound"));
      if (current.reason === "blocked") {
        return {
          title,
          text: resolve(
            msg(
              "Android is muting the microphone. A call or another app may be using it, or microphone access is turned off in quick settings.",
            ),
          ),
        };
      }
      const external = current.input?.type === "MicrophoneBuiltIn" ? null : current.input;
      return {
        title,
        text: external
          ? resolve(
              msg`The microphone “${{ name: external.name }}” sends no sound. Disconnect it and record again.`,
            )
          : resolve(
              msg(
                "The phone microphone sends no sound. Close other apps that use the microphone, then record again.",
              ),
            ),
      };
    }
    case "switched":
      return {
        title: resolve(msg("Switched to the phone microphone")),
        text: resolve(
          msg`“${{ name: current.from.name }}” sent no sound, so the recording continues with the phone microphone. About ${{ count: current.missingSeconds }} s are missing. From now on the phone microphone comes first; change this in Settings › Voice.`,
        ),
      };
    case "recovered":
      return {
        title: resolve(msg("Your recording has sound again")),
        text: resolve(
          msg`The microphone records again. About ${{ count: current.missingSeconds }} s are missing.`,
        ),
      };
  }
}

/**
 * Connects the native silence watch to the dictation: starts it with each recording, feeds it the
 * levels JS samples anyway, and turns its events into the in-app notice, a notification while
 * the app is not on screen, and a demoted microphone after a fallback. A no-op without the
 * Android module.
 */
export function createRecordingSilenceWatch(
  session: Pick<VoiceInputSession, "subscribe" | "getSnapshot">,
  registry: AtomRegistry.AtomRegistry,
) {
  const native = recordingSilenceModule;
  if (!native) {
    return {
      track: <T extends object>(recorder: T) => recorder,
      feed: () => {},
      dispose: () => {},
    };
  }
  let latest: object | null = null;
  let recording = false;
  let watching = false;

  // A safety net: a recorder the watch cannot take must not break the dictation.
  const watch = (recorder: object) => {
    try {
      return native.watchRecordingSilence(recorder);
    } catch {
      return false;
    }
  };

  const showNotification = (current: RecordingSilenceNotice) => {
    if (AppState.currentState === "active") return native.hideRecordingSilenceNotice();
    const { title, text } = describeRecordingSilence(current);
    native.showRecordingSilenceNotice(m(msg("Recording problems")), title, text);
  };

  const sync = () => {
    const now = session.getSnapshot().state.phase === "recording";
    if (now === recording) return;
    recording = now;
    if (now) {
      setNotice(null);
      native.hideRecordingSilenceNotice();
      watching = latest !== null && watch(latest);
      return;
    }
    if (!watching) return;
    watching = false;
    native.stopRecordingSilenceWatch();
    native.hideRecordingSilenceNotice();
    if (notice?.kind === "silent") setNotice(null);
  };

  acknowledge = () => {
    if (watching) native.acknowledgeRecordingSilence();
    native.hideRecordingSilenceNotice();
  };

  const events = native.addListener("onRecordingSilence", (event) => {
    if (!watching) return;
    let next: RecordingSilenceNotice;
    switch (event.state) {
      case "silent":
        next = { kind: "silent", reason: event.reason, input: event.input };
        break;
      case "switched":
        demote(registry, event.from.uid);
        next = { kind: "switched", from: event.from, missingSeconds: seconds(event.missingMs) };
        break;
      case "sound":
        next = { kind: "recovered", missingSeconds: seconds(event.missingMs) };
        break;
    }
    setNotice(next);
    showNotification(next);
  });
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") {
      expireInfoNotice();
      return native.hideRecordingSilenceNotice();
    }
    // An alert raised on screen still reaches a user who leaves the app before reading it.
    if (watching && notice?.kind === "silent") showNotification(notice);
  });
  const unsubscribe = session.subscribe(sync);

  return {
    /** Wraps the recorder factory's result, so the watch gets the native object that records. */
    track<T extends object>(recorder: T): T {
      latest = recorder;
      return recorder;
    },
    feed(level: number | null | undefined) {
      if (watching) native.feedRecordingLevel(level ?? null);
    },
    dispose() {
      unsubscribe();
      events.remove();
      appState.remove();
      if (watching) native.stopRecordingSilenceWatch();
      watching = false;
      acknowledge = () => {};
    },
  };
}
