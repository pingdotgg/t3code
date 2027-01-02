const MICROPHONE_KINDS = ["wired", "builtIn", "bluetooth", "carPlay"] as const;

export type MicrophoneKind = (typeof MICROPHONE_KINDS)[number];

export interface MicrophoneDevice {
  readonly kind: MicrophoneKind;
  readonly uid: string;
  readonly name: string;
}

export type MicrophoneEntry = { readonly kind: MicrophoneKind } | MicrophoneDevice;

export interface MicrophoneInput {
  readonly uid: string;
  readonly name: string;
  readonly type: string;
}

// A car without CarPlay, and Android Auto, routes its microphone over Bluetooth, so it is a Bluetooth device.
const KIND_BY_PORT_TYPE: Readonly<Record<string, MicrophoneKind>> = {
  MicrophoneWired: "wired",
  USBAudio: "wired",
  LineIn: "wired",
  BluetoothHFP: "bluetooth",
  BluetoothSCO: "bluetooth",
  BluetoothLE: "bluetooth",
  MicrophoneBuiltIn: "builtIn",
  CarAudio: "carPlay",
};

const DEVICE_KINDS: ReadonlySet<MicrophoneKind> = new Set(["wired", "bluetooth"]);

const rank = (kind: MicrophoneKind) => MICROPHONE_KINDS.indexOf(kind);

export function isMicrophoneKind(value: unknown): value is MicrophoneKind {
  return (MICROPHONE_KINDS as ReadonlyArray<unknown>).includes(value);
}

export function isMicrophoneDevice(entry: MicrophoneEntry): entry is MicrophoneDevice {
  return "uid" in entry;
}

export function microphoneEntryKey(entry: MicrophoneEntry): string {
  return isMicrophoneDevice(entry) ? entry.uid : `kind:${entry.kind}`;
}

export function microphoneOrder(
  saved: ReadonlyArray<MicrophoneEntry> = [],
  platform: "ios" | "android" = "ios",
): ReadonlyArray<MicrophoneEntry> {
  const kinds = MICROPHONE_KINDS.filter((kind) => platform === "ios" || kind !== "carPlay");
  const order: MicrophoneEntry[] = [];
  const keys = new Set<string>();
  for (const entry of saved) {
    if (!kinds.includes(entry.kind)) continue;
    const row =
      isMicrophoneDevice(entry) && DEVICE_KINDS.has(entry.kind) ? entry : { kind: entry.kind };
    const key = microphoneEntryKey(row);
    if (keys.has(key)) continue;
    keys.add(key);
    order.push(row);
  }
  for (const kind of kinds) {
    if (keys.has(`kind:${kind}`)) continue;
    const lastDevice = order.map((entry) => entry.kind).lastIndexOf(kind);
    const below = order.findIndex(
      (entry) => !isMicrophoneDevice(entry) && rank(entry.kind) > rank(kind),
    );
    order.splice(lastDevice !== -1 ? lastDevice + 1 : below !== -1 ? below : order.length, 0, {
      kind,
    });
  }
  return order;
}

export function rememberMicrophones(
  order: ReadonlyArray<MicrophoneEntry>,
  inputs: ReadonlyArray<MicrophoneInput>,
): ReadonlyArray<MicrophoneEntry> {
  let next: MicrophoneEntry[] | null = null;
  for (const input of inputs) {
    const kind = KIND_BY_PORT_TYPE[input.type];
    if (!kind || !DEVICE_KINDS.has(kind)) continue;
    const current = next ?? order;
    const index = current.findIndex((entry) => microphoneEntryKey(entry) === input.uid);
    const existing = current[index];
    if (existing && isMicrophoneDevice(existing) && existing.name === input.name) continue;
    next ??= [...order];
    const device = { kind, uid: input.uid, name: input.name };
    if (index !== -1) {
      next[index] = device;
      continue;
    }
    const kindRow = next.findIndex((entry) => microphoneEntryKey(entry) === `kind:${kind}`);
    next.splice(kindRow === -1 ? next.length : kindRow, 0, device);
  }
  return next ?? order;
}

export function isBluetoothMicrophoneInput(input: Pick<MicrophoneInput, "type">): boolean {
  return KIND_BY_PORT_TYPE[input.type] === "bluetooth";
}

/** True when any Bluetooth entry ranks ahead of the always-present built-in microphone. */
export function allowsBluetoothMicrophone(order: ReadonlyArray<MicrophoneEntry>): boolean {
  const builtInIndex = order.findIndex((entry) => entry.kind === "builtIn");
  const bluetoothIndex = order.findIndex((entry) => entry.kind === "bluetooth");
  return bluetoothIndex !== -1 && (builtInIndex === -1 || bluetoothIndex < builtInIndex);
}

/** Moves the built-in microphone ahead of all Bluetooth entries while keeping wired devices above it. */
export function preferBuiltInOverBluetooth(
  order: ReadonlyArray<MicrophoneEntry>,
): ReadonlyArray<MicrophoneEntry> {
  const firstBluetooth = order.findIndex((entry) => entry.kind === "bluetooth");
  const builtInIndex = order.findIndex((entry) => entry.kind === "builtIn");
  if (firstBluetooth === -1 || builtInIndex === -1 || builtInIndex < firstBluetooth) {
    return order;
  }
  const next = [...order];
  const [builtIn] = next.splice(builtInIndex, 1);
  next.splice(firstBluetooth, 0, builtIn!);
  return next;
}

/** The connected input of the first entry that has one, or null for the system default. */
export function preferredMicrophoneInput<Input extends MicrophoneInput>(
  inputs: ReadonlyArray<Input>,
  order: ReadonlyArray<MicrophoneEntry>,
): Input | null {
  const listed = new Set(order.filter(isMicrophoneDevice).map((device) => device.uid));
  for (const entry of order) {
    const input = inputs.find((candidate) =>
      isMicrophoneDevice(entry)
        ? candidate.uid === entry.uid
        : KIND_BY_PORT_TYPE[candidate.type] === entry.kind && !listed.has(candidate.uid),
    );
    if (input) return input;
  }
  return null;
}
