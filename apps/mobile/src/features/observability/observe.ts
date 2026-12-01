import Constants from "expo-constants";

const extra = Constants.expoConfig?.extra;
const relayUrl: unknown = extra?.relay?.url;
const projectId: unknown = extra?.eas?.projectId;
const appVariant: unknown = extra?.appVariant;

function loadObserve(): typeof import("expo-observe").Observe | undefined {
  if (
    typeof relayUrl !== "string" ||
    !relayUrl.trim() ||
    typeof projectId !== "string" ||
    !projectId.trim()
  ) {
    return undefined;
  }
  try {
    // Importing Observe installs a global error handler; do it only for configured builds.
    return (require("expo-observe") as typeof import("expo-observe")).Observe;
  } catch {
    console.warn("[observe] crash reporting is unavailable in this build");
    return undefined;
  }
}

const observe = loadObserve();
export const crashReportingAvailable = observe !== undefined;

export function reportRenderError(error: unknown): void {
  observe?.reportError(error);
}

interface PromiseRejectionTracker {
  readonly enablePromiseRejectionTracker?: (options: {
    readonly allRejections: boolean;
    readonly onUnhandled: (id: number, rejection: unknown) => void;
  }) => void;
}

// React Native tracks unhandled rejections only in development, for LogBox; Observe has no hook.
if (!__DEV__ && observe) {
  const hermes: PromiseRejectionTracker | undefined = Reflect.get(globalThis, "HermesInternal");
  hermes?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, rejection) => observe.reportError(rejection),
  });
}

let latestConfiguration = 0;

// While sending is off, a dispatch pass drops what it finds, so one runs before turning it back on.
// Best effort: Observe skips the pass while it is backing off from a failed send.
export async function setCrashReportsEnabled(enabled: boolean) {
  if (!observe) return;
  const configuration = ++latestConfiguration;
  if (enabled) {
    await observe.dispatchEvents();
    if (configuration !== latestConfiguration) return;
  }
  observe.configure({
    dispatchingEnabled: enabled,
    ...(typeof appVariant === "string" ? { environment: appVariant } : {}),
  });
}

if (crashReportingAvailable) {
  // Observe keeps its last configuration across launches; configuring it off while the setting
  // loads would drop the last session's native crash. Imported lazily so the persistence graph
  // never runs ahead of the imports `index.ts` orders first.
  const changedSinceLoad = () => latestConfiguration !== 0;
  void import("../../persistence/imperative")
    .then(({ loadPreferences }) => loadPreferences())
    .then(
      (preferences) =>
        changedSinceLoad()
          ? undefined
          : setCrashReportsEnabled(preferences.crashReportsEnabled !== false),
      // Observe keeps the last choice it was given, which stands in for the unreadable one.
      (error: unknown) => console.warn("[observe] could not read the crash report setting", error),
    )
    .catch((error: unknown) => {
      console.warn("[observe] could not apply the crash report setting", error);
    });
}
