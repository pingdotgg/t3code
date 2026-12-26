import * as Schema from "effect/Schema";

/** apps/web's DeviceTabTarget: the device a right-panel device tab shows. */
export const DeviceTabTarget = Schema.Struct({
  hostId: Schema.String,
  deviceId: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  name: Schema.String,
});
export type DeviceTabTarget = typeof DeviceTabTarget.Type;

/** apps/web's device tab id for `target`. */
export const deviceTabId = (target: Pick<DeviceTabTarget, "hostId" | "deviceId">) =>
  `device:${encodeURIComponent(target.hostId)}:${encodeURIComponent(target.deviceId)}`;
