import * as Component from "effect/ui/Component";

/** The device panel loads lazily into its own chunk, as React's device surface does. */
export const LazyDevicePanel = Component.lazy("DevicePanel", () =>
  import("../device/DevicePanel.ts").then((module) => module.DevicePanel),
);

/** Whether the device panel module is part of this build. */
export const devicePanelAvailable = true;
