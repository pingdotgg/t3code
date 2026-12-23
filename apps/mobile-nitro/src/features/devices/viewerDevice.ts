import type { ViewerDevice } from "@t3tools/client-runtime/device/own-device";
import { Platform } from "nitro-ui-core";

import { t3Platform } from "../../platform/native.ts";

let names: ReadonlyArray<string> | undefined;

// Android reports its model and the iOS Simulator its own name. The native read is kept for the
// app's run and made only once a listed device could be this one.
export const viewerDevice: ViewerDevice = {
  platform: Platform.OS,
  names: () => (names ??= [t3Platform().getAppBuild().deviceName]),
};
