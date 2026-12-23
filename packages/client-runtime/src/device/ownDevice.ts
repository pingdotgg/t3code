import type { DeviceSummary } from "@t3tools/contracts";

type ListedDevice = Pick<DeviceSummary, "platform" | "physical" | "name">;

/** What a client knows of the device it runs on. */
export interface ViewerIdentity {
  /** False in a simulator or emulator. */
  readonly physical: boolean;
  /** Android: its model. iOS: the name of the simulator the client runs in. */
  readonly names: ReadonlyArray<string | null | undefined>;
}

/** The client's own device. `identity` is read only for a listed device that could be it. */
export interface ViewerDevice {
  readonly platform: string;
  /** Null when the client cannot tell which device it runs on. */
  readonly identity: () => ViewerIdentity | null;
}

/** An Android client's identity from its model; Android Studio's emulator images name theirs. */
export function androidViewerIdentity(model: string | null | undefined): ViewerIdentity | null {
  const name = model?.trim().toLowerCase();
  if (!name) return null;
  const emulator =
    name.startsWith("sdk_") || name.includes("emulator") || name.includes("android sdk built for");
  return { physical: !emulator, names: [model] };
}

/**
 * Whether a listed device could be the one a client on `viewerPlatform` runs on. A listed
 * physical iPhone never is: those are pool devices.
 */
export function canBeOwnDevice(
  device: ListedDevice | undefined,
  viewerPlatform: string,
): device is ListedDevice {
  return (
    device !== undefined &&
    device.platform === viewerPlatform &&
    !(device.platform === "ios" && device.physical)
  );
}

/**
 * Whether a listed device may be the viewer's own: a reason to warn, not to forbid. Hosts name a
 * physical Android device by its model and a simulator by its own name. A viewer that cannot rule
 * itself out matches too: one that does not know its device, and an Android emulator looking at
 * an emulator, which hosts list by a name no app can read.
 */
export function isOwnDevice(device: ListedDevice | undefined, viewer: ViewerDevice): boolean {
  if (!canBeOwnDevice(device, viewer.platform)) return false;
  const identity = viewer.identity();
  if (!identity) return true;
  if (identity.physical !== device.physical) return false;
  if (device.platform === "android" && !device.physical) return true;
  const listed = device.name.trim().toLowerCase();
  return identity.names.some((name) => {
    const own = name?.trim().toLowerCase();
    if (!own) return false;
    return listed === own || (device.platform === "android" && listed.endsWith(` ${own}`));
  });
}

/**
 * The key of the preview known to show the viewer's own device, carried across listings. A host
 * can omit a device for one refresh while its session lives on: an unlisted device keeps what was
 * known, so a gap neither starts a mirror of the viewer nor stops a stream of another device.
 */
export function knownOwnDeviceKey(
  known: string | null,
  key: string,
  device: ListedDevice | undefined,
  viewer: ViewerDevice,
): string | null {
  if (!device) return known;
  if (isOwnDevice(device, viewer)) return key;
  return known === key ? null : known;
}

/** The model a full Android user agent names before ` Build/`. A reduced one has none. */
export function androidModelFromUserAgent(userAgent: string): string | null {
  const end = userAgent.indexOf(" Build/");
  const start = end < 0 ? -1 : userAgent.lastIndexOf(";", end);
  if (start < 0 || !userAgent.includes("Android")) return null;
  return userAgent.slice(start + 1, end).trim() || null;
}

interface ViewerNavigator {
  readonly userAgent: string;
  readonly userAgentData?: {
    readonly getHighEntropyValues?: (hints: string[]) => Promise<{ readonly model?: string }>;
  };
}

/** An Android browser's model: from the user agent, else from client hints where it has them. */
export function viewerAndroidModel(navigator: ViewerNavigator): Promise<string | null> {
  const model = androidModelFromUserAgent(navigator.userAgent);
  const hints = navigator.userAgentData;
  if (model || !navigator.userAgent.includes("Android") || !hints?.getHighEntropyValues) {
    return Promise.resolve(model);
  }
  return hints.getHighEntropyValues(["model"]).then(
    (values) => values.model?.trim() || null,
    () => null,
  );
}
