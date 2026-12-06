import type { DeviceLogLevel } from "./deviceLogFormat";

export interface DeviceLogSink {
  readonly isEnabled: () => boolean;
  readonly write: (level: DeviceLogLevel, args: ReadonlyArray<unknown>, flush?: boolean) => void;
}

const SINK_KEY = Symbol.for("t3.mobile.deviceLog.sink");
const current = () =>
  (globalThis as Record<PropertyKey, unknown>)[SINK_KEY] as DeviceLogSink | undefined;

export const registerDeviceLogSink = (sink: DeviceLogSink) => {
  (globalThis as Record<PropertyKey, unknown>)[SINK_KEY] = sink;
};
export const deviceLogEnabled = () => current()?.isEnabled() ?? false;
export const writeDeviceLog = (
  level: DeviceLogLevel,
  args: ReadonlyArray<unknown>,
  flush?: boolean,
) => current()?.write(level, args, flush);
