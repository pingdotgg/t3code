import Constants from "expo-constants";
import { Observe } from "expo-observe";

// Importing expo-observe installs its global JS error handler; reports leave only through the relay.
const relayUrl: unknown = Constants.expoConfig?.extra?.relay?.url;
const appVariant: unknown = Constants.expoConfig?.extra?.appVariant;

export const crashReportingAvailable = typeof relayUrl === "string" && relayUrl.trim() !== "";

let sending: boolean | undefined;

/** Records a caught error for crash reporting, unless crash reports are off. */
export function reportError(error: unknown) {
  if (sending !== false) Observe.reportError(error);
}

interface PromiseRejectionTracker {
  readonly enablePromiseRejectionTracker?: (options: {
    readonly allRejections: boolean;
    readonly onUnhandled: (id: number, rejection: unknown) => void;
  }) => void;
}

// React Native tracks unhandled rejections only in development, for LogBox; Observe has no hook.
if (!__DEV__) {
  const hermes: PromiseRejectionTracker | undefined = Reflect.get(globalThis, "HermesInternal");
  hermes?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, rejection) => reportError(rejection),
  });
}

let latestConfiguration = 0;

/**
 * Turns crash reports on or off with the library's own settings. While sending is off, a dispatch
 * pass drops what it finds, so one runs before sending is turned back on. Best effort: Observe
 * skips the pass while it is backing off from a failed send.
 */
export async function setCrashReportsEnabled(enabled: boolean) {
  const next = crashReportingAvailable && enabled;
  if (next === sending) return;
  sending = next;
  const configuration = ++latestConfiguration;
  if (next) {
    await Observe.dispatchEvents();
    if (configuration !== latestConfiguration) return;
  }
  Observe.configure({
    dispatchingEnabled: next,
    errorHandlingEnabled: next,
    ...(typeof appVariant === "string" ? { environment: appVariant } : {}),
  });
}

// Observe keeps its last configuration across launches. `mobileTelemetry.ts` applies the saved
// level once it loads; configuring it off before then would drop the last session's native crash.
if (!crashReportingAvailable) void setCrashReportsEnabled(false);
