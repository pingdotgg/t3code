import type { DeviceSummary } from "@t3tools/contracts";

/**
 * The listed name to compare with the viewer's own model, for a device the viewer could be
 * running on. Only a physical Android device is one: the rest are simulators and emulators.
 */
export function ownDeviceCandidate(
  device: Pick<DeviceSummary, "platform" | "physical" | "name"> | undefined,
): string | undefined {
  return device?.platform === "android" && device.physical ? device.name : undefined;
}

/** The model an Android WebView names before ` Build/`. Chrome's reduced user agent has none. */
export function androidModelFromUserAgent(userAgent: string): string | null {
  const end = userAgent.indexOf(" Build/");
  const start = end < 0 ? -1 : userAgent.lastIndexOf(";", end);
  if (start < 0 || !userAgent.includes("Android")) return null;
  return userAgent.slice(start + 1, end).trim() || null;
}

/**
 * Whether a listed device is the one the viewer runs on. Hosts name a physical Android device by
 * its model, alone or after the manufacturer. Two phones of one model match too, so a match is
 * something to warn about, not to forbid.
 */
export function isOwnDevice(candidate: string | undefined, model: string | null): boolean {
  if (!candidate || !model) return false;
  const name = candidate.trim().toLowerCase();
  const own = model.trim().toLowerCase();
  return own.length > 0 && (name === own || name.endsWith(` ${own}`));
}

export interface ListedOwnDeviceCandidate {
  readonly key: string;
  readonly name: string;
}

/**
 * The name to check a preview against, across listings. A host can omit a device for one refresh
 * while its session and stream live on, so a missing name keeps the last one listed.
 */
export function listedOwnDeviceCandidate(
  known: ListedOwnDeviceCandidate | null,
  key: string | undefined,
  name: string | undefined,
): ListedOwnDeviceCandidate | null {
  if (!key || !name || (known?.key === key && known.name === name)) return known;
  return { key, name };
}

interface ViewerNavigator {
  readonly userAgent: string;
  readonly userAgentData?: {
    readonly getHighEntropyValues?: (hints: string[]) => Promise<{ readonly model?: string }>;
  };
}

/** The viewer's Android model: from the user agent, else from client hints where a browser has them. */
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
