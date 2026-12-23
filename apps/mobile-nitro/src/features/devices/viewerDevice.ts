import {
  androidViewerIdentity,
  type ViewerDevice,
} from "@t3tools/client-runtime/device/own-device";
import { Platform } from "nitro-ui-core";

import { t3Platform } from "../../platform/native.ts";

let deviceName: string | undefined;

// Android reports its model and the iOS Simulator its own name; a real iPhone reports a generic
// name that no simulator has. The native read is kept for the app's run and made only once a
// listed device could be this one.
export const viewerDevice: ViewerDevice = {
  platform: Platform.OS,
  identity: () => {
    deviceName ??= t3Platform().getAppBuild().deviceName;
    return Platform.OS === "android"
      ? androidViewerIdentity(deviceName)
      : { physical: false, names: [deviceName] };
  },
};
