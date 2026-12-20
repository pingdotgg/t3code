import { Platform } from "nitro-ui-core";

import { t3Platform } from "./native.ts";

let version: readonly number[] | undefined;

export function isIOSBefore(major: number, minor = 0): boolean {
  if (Platform.OS !== "ios") return false;
  version ??= t3Platform().getAppBuild().systemVersion.split(".").map(Number);
  const [installedMajor = 0, installedMinor = 0] = version;
  return installedMajor < major || (installedMajor === major && installedMinor < minor);
}
