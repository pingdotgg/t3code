import type { VoiceMicrophoneEntry } from "@t3tools/contracts/settings";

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
 * apps/web's preferredMicrophone: the first saved entry that is connected now. Before permission
 * the browser hides ids, so the first entry is used.
 */
export function preferredMicrophone(
  order: ReadonlyArray<VoiceMicrophoneEntry>,
  devices: ReadonlyArray<BrowserMicrophone>,
): VoiceMicrophoneEntry {
  if (devices.every((device) => !device.deviceId)) return order[0] ?? SYSTEM_DEFAULT;
  return (
    order.find(
      (entry) =>
        entry.kind === "default" || devices.some((device) => device.deviceId === entry.deviceId),
    ) ?? SYSTEM_DEFAULT
  );
}

/** apps/web's preferredMicrophoneId: the preferred entry's `deviceId`, or "" for System default. */
export function preferredMicrophoneId(
  order: ReadonlyArray<VoiceMicrophoneEntry>,
  devices: ReadonlyArray<BrowserMicrophone>,
): string {
  const entry = preferredMicrophone(order, devices);
  return entry.kind === "device" ? entry.deviceId : "";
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
