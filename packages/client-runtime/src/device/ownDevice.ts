import type { DeviceSummary } from "@t3tools/contracts";

type ListedDevice = Pick<DeviceSummary, "platform" | "physical" | "name">;

/** The client's own device. `names` is read only for a listed device that could be it. */
export interface ViewerDevice {
  readonly platform: string;
  /** Android: the model of a physical device. iOS: the name of the simulator the client runs in. */
  readonly names: () => ReadonlyArray<string | null | undefined>;
}

/**
 * Whether a listed device could be the one a client on `viewerPlatform` runs on. Hosts list a
 * client's own device only as a physical Android device or an iOS simulator: listed physical
 * iPhones are pool devices, and an Android emulator is listed by a name the app cannot read.
 */
export function canBeOwnDevice(
  device: ListedDevice | undefined,
  viewerPlatform: string,
): device is ListedDevice {
  return (
    device !== undefined &&
    device.platform === viewerPlatform &&
    device.physical === (device.platform === "android")
  );
}

/**
 * Whether a listed device is the one the viewer runs on. Hosts name a physical Android device by
 * its model, alone or after the manufacturer, and a simulator by its own name. Two devices of one
 * model or name match too, so a match is something to warn about, not to forbid.
 */
export function isOwnDevice(device: ListedDevice | undefined, viewer: ViewerDevice): boolean {
  if (!canBeOwnDevice(device, viewer.platform)) return false;
  const listed = device.name.trim().toLowerCase();
  return viewer.names().some((name) => {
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
