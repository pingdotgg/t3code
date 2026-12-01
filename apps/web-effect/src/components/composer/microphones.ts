import type { VoiceMicrophoneEntry } from "@t3tools/contracts";

/** The fields of a browser audio input the choice reads. */
export interface BrowserMicrophone {
  readonly deviceId: string;
  readonly label: string;
}

const SYSTEM_DEFAULT: VoiceMicrophoneEntry = { kind: "default" };

/**
 * apps/web's microphoneOrder: the saved order, falling back to the legacy single choice. The
 * caller only reads it, so a missing System default row needs no repair.
 */
export function microphoneOrder(settings: {
  readonly voiceMicrophones: ReadonlyArray<VoiceMicrophoneEntry>;
  readonly voiceMicrophone?: string | null | undefined;
}): ReadonlyArray<VoiceMicrophoneEntry> {
  if (settings.voiceMicrophones.length > 0) return settings.voiceMicrophones;
  return settings.voiceMicrophone
    ? [{ kind: "device", deviceId: settings.voiceMicrophone, label: "" }, SYSTEM_DEFAULT]
    : [SYSTEM_DEFAULT];
}

/**
 * apps/web's preferredMicrophoneId: the first saved entry that is connected now, as a `deviceId`,
 * or "" for System default. Before permission the browser hides ids, so the first entry is used.
 */
export function preferredMicrophoneId(
  order: ReadonlyArray<VoiceMicrophoneEntry>,
  devices: ReadonlyArray<BrowserMicrophone>,
): string {
  const entry = devices.every((device) => !device.deviceId)
    ? order[0]
    : order.find(
        (candidate) =>
          candidate.kind === "default" ||
          devices.some((device) => device.deviceId === candidate.deviceId),
      );
  return entry?.kind === "device" ? entry.deviceId : "";
}

const entryKey = (entry: VoiceMicrophoneEntry) =>
  entry.kind === "default" ? "default" : `device:${entry.deviceId}`;

/** apps/web's preferMicrophone: moves an entry to the top, adding it when it is not listed yet. */
export function preferMicrophone(
  order: ReadonlyArray<VoiceMicrophoneEntry>,
  entry: VoiceMicrophoneEntry,
): ReadonlyArray<VoiceMicrophoneEntry> {
  const key = entryKey(entry);
  const existing = order.find((candidate) => entryKey(candidate) === key);
  return [existing ?? entry, ...order.filter((candidate) => entryKey(candidate) !== key)];
}
