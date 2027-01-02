import {
  getClientSettings,
  isClientSettingsHydrated,
  updateClientSettings,
} from "../hooks/useSettings";
import { type MicrophoneEntry, microphoneOrder, preferredMicrophoneIds } from "./microphoneOrder";
import { getMessages, msg } from "gt-react";

export type BrowserMicrophone = Pick<MediaDeviceInfo, "deviceId" | "label">;

/** Audio inputs as the browser reports them. Labels stay empty until microphone permission. */
export async function listAudioInputs(): Promise<BrowserMicrophone[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((device) => device.kind === "audioinput")
    .map(({ deviceId, label }) => ({ deviceId, label }));
}

export async function listBrowserMicrophones(): Promise<BrowserMicrophone[]> {
  const m = await getMessages();
  return (await listAudioInputs()).map(({ deviceId, label }, index) => ({
    deviceId,
    label: label || m(msg`Microphone ${{ number: index + 1 }}`),
  }));
}

/** Applies a change to the saved order. Skipped before hydration so defaults never replace a saved order. */
export function updateMicrophoneOrder(
  change: (order: ReadonlyArray<MicrophoneEntry>) => ReadonlyArray<MicrophoneEntry>,
): ReadonlyArray<MicrophoneEntry> {
  const known = microphoneOrder(getClientSettings());
  if (!isClientSettingsHydrated()) return known;
  const next = change(known);
  if (next !== known) void updateClientSettings({ voiceMicrophones: [...next] });
  return next;
}

/**
 * Saved microphone ids to try in order without calling `enumerateDevices()`.
 * Chromium can enumerate cameras and trigger a Windows Camera prompt even for audio-only recording.
 */
export function recordingMicrophoneIds(): ReadonlyArray<string> {
  return preferredMicrophoneIds(microphoneOrder(getClientSettings()));
}
