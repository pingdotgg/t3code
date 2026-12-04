import { type LiveActivity } from "expo-widgets";
import {
  configureAndroidAgentNotifications,
  clearAndroidAgentNotifications,
} from "./androidNotifications";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { AppState, Platform } from "react-native";
import { msg } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { findErrorTraceId } from "@t3tools/client-runtime/errors";
import { callLiveAgents } from "@t3tools/client-runtime/live-agents";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { m } from "../../i18n/messages";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { environmentServerConfigsAtom } from "../../state/server";
import { MobilePreferencesStore, type Preferences } from "../../persistence/mobile-preferences";
import * as MobileStorage from "../../persistence/mobile-storage";
import {
  clearAgentAwarenessRegistrationRecord,
  loadPreferences,
} from "../../persistence/imperative";
import type { AgentActivityProps } from "../../widgets/AgentActivity";
import {
  agentActivityText,
  type AgentActivityWidgetSource,
} from "../../widgets/agentActivityWidgetTimeline";
import { publishAgentActivityWidget } from "../../widgets/publishAgentActivityWidget";
import {
  dismissEndedAgentLiveActivities,
  getAgentLiveActivities,
  startAgentLiveActivity,
} from "./agentLiveActivity";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";
import { supportsAgentAwarenessPush } from "./capabilities";

const encodeRegistrationSignature = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const REMOTE_ACTIVITY_REGISTRATION_RETRY_MS = 15_000;

const AgentAwarenessOperation = Schema.Literals([
  "read-notification-permissions",
  "read-native-push-token",
  "load-device-registration-identifier",
  "load-device-registration-preferences",
  "read-live-activity-push-token",
  "load-live-activity-registration-identifier",
  "list-active-live-activities",
  "load-live-activity-prime-preferences",
  "prime-live-activity",
  "load-registration-record",
  "load-pending-unregistration",
  "save-pending-unregistration",
]);

export class AgentAwarenessOperationError extends Schema.TaggedError<AgentAwarenessOperationError>()(
  "AgentAwarenessOperationError",
  {
    operation: AgentAwarenessOperation,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Agent awareness operation ${this.operation} failed.`;
  }
}

export type AgentAwarenessRegistrationServices =
  | MobileStorage.MobileStorage
  | MobilePreferencesStore;

export type AgentAwarenessRegistrationError =
  | Effect.Error<ReturnType<typeof registerDevice>>
  | Effect.Error<ReturnType<typeof registerLiveActivityPushToken>>;

const AgentActivitySnapshot = Schema.Struct({
  aggregate: Schema.NullOr(RelayAgentActivityAggregateState),
});
const decodeAgentActivitySnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AgentActivitySnapshot),
);

// ActivityKit returns new wrappers per id; serialize by id to prevent stale-token registration.
const activityPushTokenLocks = new Map<string, Semaphore.Semaphore>();
// Each accepted registration makes Live agents replay the aggregate, which
// repairs drifted or orphaned activities, so dedupe only within a short window:
// refresh bursts collapse to one request, but a foreground after real time away
// still replays.
const ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS = 60_000;
// Matches the module's stale window so activities expire even if registration fails.
const LIVE_ACTIVITY_STALE_AFTER_MS = 10 * 60_000;
const liveActivityStaleDate = () => new Date(Date.now() + LIVE_ACTIVITY_STALE_AFTER_MS);
const registeredActivityPushTokens = new Map<string, number>();
// Live Activity tokens of the account that just signed out, which
// `unregisterAgentAwarenessDevice` releases.
let releasedActivityPushTokens: string[] = [];
// Refreshes can overlap (sign-in, foreground, retry); only the newest read may
// repaint, so a slow older response never overwrites newer rows.
let widgetSnapshotReads = 0;
let androidDeviceReplayedAt: number | null = null;
let lastNativePushToken: string | null = null;
let registeredWithPushToken = false;
let nativePushTokenRotations = 0;
let pushTokenSubscription: { remove: () => void } | null = null;
let appStateSubscription: { remove: () => void } | null = null;
// Retries a signed-out phone's unregistration on every return to the app.
let pendingUnregistrationRetry: { remove: () => void } | null = null;
let loggedLiveAgentsMissing = false;

// Settings toggles must reflect this, not just local permission or saved
// preferences: an unaccepted device receives nothing.
export type AgentAwarenessRegistrationStatus = "unknown" | "pending" | "registered" | "failed";
let registrationStatus: AgentAwarenessRegistrationStatus = "unknown";
const registrationStatusListeners = new Set<() => void>();

function setRegistrationStatus(
  next: AgentAwarenessRegistrationStatus,
  withPushToken = registeredWithPushToken,
): void {
  if (registrationStatus === next && registeredWithPushToken === withPushToken) {
    return;
  }
  registrationStatus = next;
  registeredWithPushToken = withPushToken;
  for (const listener of registrationStatusListeners) {
    listener();
  }
}

export function getAgentAwarenessRegistrationStatus(): AgentAwarenessRegistrationStatus {
  return registrationStatus;
}

// Live Activities use their own push tokens, so device registration alone does not mean
// Live agents can deliver notifications.
export function agentAwarenessNotificationsReady(): boolean {
  return registrationStatus === "registered" && registeredWithPushToken;
}

export function subscribeAgentAwarenessRegistrationStatus(listener: () => void): () => void {
  registrationStatusListeners.add(listener);
  return () => {
    registrationStatusListeners.delete(listener);
  };
}
let activeLiveActivityRegistrationRetry: ReturnType<typeof setTimeout> | null = null;
// The signed-in T3 Connect account. Pushes fan out to the accounts that own
// environment links, so the phone always registers as the account (with its
// Clerk session token from the managed relay session), never its own identity.
let accountId: string | null = null;
let deviceRegistrationGeneration = 0;
let activeDeviceRegistration: {
  readonly input: DeviceRegistrationInput;
  operation: Promise<void>;
} | null = null;
let pendingDeviceRegistration: {
  readonly input: DeviceRegistrationInput;
  readonly context: string;
} | null = null;

interface DeviceRegistrationInput {
  readonly observedPushToken?: string;
}

interface RegisterDeviceInput extends DeviceRegistrationInput {
  readonly preferencesOverride?: Partial<Preferences>;
}

// Development builds are Xcode-signed and receive sandbox APNs tokens;
// preview and production builds are distribution-signed and use production
// APNs. Live agents routes each device's pushes accordingly.
function resolveApsEnvironment(appVariant: unknown): "sandbox" | "production" {
  return appVariant === "development" ? "sandbox" : "production";
}

// Without Live agents the phone has no remote push at all.
function readLiveAgentsConfig() {
  const { url, database } = resolveCloudPublicConfig().spacetime;
  if (url === null) {
    if (!loggedLiveAgentsMissing) {
      loggedLiveAgentsMissing = true;
      logRegistrationError("remote push disabled", "Live agents is not configured");
    }
    return null;
  }
  return { url, database };
}

// Connection options for acting as the signed-in account, or null when there
// is no account session to act as.
const liveAgentsAccountOptions = Effect.fn("remoteRegistration.liveAgentsAccountOptions")(
  function* () {
    const liveAgents = readLiveAgentsConfig();
    const session = appAtomRegistry.get(managedRelaySessionAtom);
    if (!liveAgents || !session || session.accountId !== accountId) return null;
    const token = yield* session.readClerkSessionToken();
    return token ? { ...liveAgents, token } : null;
  },
);

function canRegisterRemoteLiveActivities(): boolean {
  return Platform.OS === "ios";
}

function canRegisterPushNotifications(): boolean {
  return Platform.OS === "ios" || Platform.OS === "android";
}

export function setAgentAwarenessAccount(next: string | null): void {
  const isExistingAccount = next !== null && next === accountId;
  if (!isExistingAccount) {
    // An unset JS account may mean remount; native configure checks the persisted account on cold start.
    if (accountId && next !== accountId) {
      clearAndroidAgentNotifications();
    }
    if (next !== null) {
      publishWidget({ kind: "loading" });
    }
    androidDeviceReplayedAt = null;
    deviceRegistrationGeneration++;
    activeDeviceRegistration = null;
    pendingDeviceRegistration = null;
    releasedActivityPushTokens.push(...registeredActivityPushTokens.keys());
    registeredActivityPushTokens.clear();
  }
  accountId = next;
  if (next === null) {
    clearAndroidAgentNotifications();
    pushTokenSubscription?.remove();
    pushTokenSubscription = null;
    appStateSubscription?.remove();
    appStateSubscription = null;
    if (activeLiveActivityRegistrationRetry) {
      clearTimeout(activeLiveActivityRegistrationRetry);
      activeLiveActivityRegistrationRetry = null;
    }
    // Without a signed-in user Live agents can no longer update or end these
    // activities, so they would sit orphaned on the lock screen.
    endLocalLiveActivities("live activity cleanup after cloud sign-out failed");
    publishWidget({ kind: "signed-out" });
    setRegistrationStatus("unknown");
    // Sign-out is the only thing that invalidates a stored registration, so the
    // next sign-in re-registers.
    void clearAgentAwarenessRegistrationRecord().catch((error: unknown) => {
      logRegistrationError("clear registration record on sign-out failed", error);
    });
    runRegistrationInBackground(
      retryPendingAgentAwarenessUnregistration(),
      "pending device unregistration failed",
    );
    return;
  }
  ensurePushTokenListener();
  ensureAppStateListener();
  if (isExistingAccount) {
    // Same account re-activating (e.g. Clerk token refresh) normally needs no
    // re-registration — but if the previous attempt never succeeded, this is
    // the only trigger that will retry it before the next cold start.
    if (registrationStatus !== "registered") {
      enqueueDeviceRegistration({}, "device registration retry after cloud session refresh failed");
    }
  } else {
    enqueueDeviceRegistration({}, "device registration after cloud sign-in failed");
  }
  runRegistrationInBackground(
    refreshActiveLiveActivityRemoteRegistration(),
    "active live activity registration after cloud sign-in failed",
  );
}

// Teardown while still signed in (e.g. the auth bridge remounting) must not
// end activities or wipe the persisted registration: Live agents still holds
// it and the next mount reuses it.
export function releaseAgentAwarenessAccount(): void {
  accountId = null;
  deviceRegistrationGeneration++;
  activeDeviceRegistration = null;
  pendingDeviceRegistration = null;
  androidDeviceReplayedAt = null;
  pushTokenSubscription?.remove();
  pushTokenSubscription = null;
  appStateSubscription?.remove();
  appStateSubscription = null;
  if (activeLiveActivityRegistrationRetry) {
    clearTimeout(activeLiveActivityRegistrationRetry);
    activeLiveActivityRegistrationRetry = null;
  }
}

// Android's FCM token waits for notification permission, and the
// "agent-alerts" channel importance is not reported: the Live agents
// `registerPushDevice` reducer has no field for either.
const permittedPushToken = Effect.fn("remoteRegistration.permittedPushToken")(function* (
  observedPushToken?: string,
) {
  if (!canRegisterPushNotifications() || !supportsAgentAwarenessPush()) {
    return null;
  }
  const permissions = yield* Effect.tryPromise({
    try: () => Notifications.getPermissionsAsync(),
    catch: (cause) =>
      new AgentAwarenessOperationError({
        operation: "read-notification-permissions",
        cause,
      }),
  });
  if (!permissions.granted) {
    return null;
  }
  if (observedPushToken) {
    lastNativePushToken = observedPushToken;
    nativePushTokenRotations++;
    return observedPushToken;
  }
  const rotationsBeforeLookup = nativePushTokenRotations;
  const token = yield* Effect.tryPromise({
    try: () => Notifications.getDevicePushTokenAsync(),
    catch: (cause) =>
      new AgentAwarenessOperationError({
        operation: "read-native-push-token",
        cause,
      }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        logRegistrationError("native push token lookup failed", error);
      }),
    ),
    Effect.orElseSucceed(() => null),
  );
  const lookedUpPushToken =
    token?.type === Platform.OS && typeof token.data === "string" && token.data.trim().length > 0
      ? token.data.trim()
      : null;
  // A rotation observed while this lookup ran is newer than what the lookup returned.
  if (lookedUpPushToken && rotationsBeforeLookup === nativePushTokenRotations) {
    lastNativePushToken = lookedUpPushToken;
  }
  // A failed lookup must not drop a token Live agents already accepted.
  return lastNativePushToken;
});

// Live agents repaints or ends the seed card only from linked environments
// that publish agent activity. Only an explicit false
// `capabilities.agentActivityPublishing` counts, since older servers omit it
// but may still publish.
function environmentPublishesToAccount(environmentId: EnvironmentId): boolean {
  const linked = appAtomRegistry
    .get(relayEnvironmentDiscovery.stateValueAtom)
    .machines.some((machine) => machine.environmentId === environmentId);
  return (
    linked &&
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .agentActivityPublishing !== false
  );
}

// Arms while foregrounded so the fresh activity's token registers at once; the
// registration replay repaints the placeholder seed within seconds. Skips
// environments that can't publish to this account, or the seed would sit on
// "Connecting" forever.
export function armAgentAwarenessLiveActivityForLocalWork(input: {
  readonly environmentId: EnvironmentId;
  readonly threadTitle: string;
  readonly projectTitle: string;
}): void {
  if (!canRegisterRemoteLiveActivities() || accountId === null) {
    return;
  }
  if (!environmentPublishesToAccount(input.environmentId)) {
    return;
  }
  void loadPreferences()
    .catch(() => null)
    .then((preferences) => {
      if (preferences?.liveActivitiesEnabled === false) {
        return;
      }
      armAgentAwarenessLiveActivityForLocalWorkNow(input);
    });
}

function armAgentAwarenessLiveActivityForLocalWorkNow(input: {
  readonly threadTitle: string;
  readonly projectTitle: string;
}): void {
  try {
    if (getAgentLiveActivities().length > 0) {
      return;
    }
    const nowIso = new Date(Date.now()).toISOString();
    const activity = startAgentLiveActivity(
      {
        text: agentActivityText(1, m),
        title: "T3 Code",
        subtitle: m(msg("Agent work in progress")),
        activeCount: 1,
        updatedAt: nowIso,
        activities: [
          {
            environmentId: "",
            threadId: "",
            projectTitle: input.projectTitle,
            threadTitle: input.threadTitle,
            modelTitle: "",
            phase: "starting",
            status: m(msg({ context: "agent status" })`Connecting`),
            updatedAt: nowIso,
            deepLink: "/",
          },
        ],
      },
      liveActivityStaleDate(),
    );
    if (!activity) {
      return;
    }
    runRegistrationInBackground(
      registerLiveActivityPushToken({ activity }).pipe(Effect.asVoid),
      "live activity arming after local task start failed",
    );
  } catch (error) {
    logRegistrationError("live activity arming failed", error);
  }
}

// What the account's card would show right now, or null when nothing can say.
const readAgentActivitySnapshot = Effect.fn("remoteRegistration.readAgentActivitySnapshot")(
  function* () {
    const options = yield* liveAgentsAccountOptions();
    if (!options) return null;
    const json = yield* callLiveAgents(options, (conn) => conn.procedures.getAgentActivity({}));
    return yield* decodeAgentActivitySnapshot(json);
  },
  Effect.catch((error) =>
    Effect.sync(() => {
      logRegistrationError("agent activity snapshot read failed", error);
      return null;
    }),
  ),
);

function logRegistrationError(context: string, error: unknown): void {
  if (!__DEV__) {
    return;
  }
  console.warn(`[agent-awareness] ${context}`, {
    message: error instanceof Error ? error.message : String(error),
    traceId: findErrorTraceId(error),
    error,
  });
}

function runRegistrationInBackground<E>(
  operation: Effect.Effect<unknown, E, AgentAwarenessRegistrationServices>,
  context: string,
): void {
  void (async () => {
    const result = await settleAsyncResult(() => runtime.runPromiseExit(operation));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      logRegistrationError(context, squashAtomCommandFailure(result));
    }
  })();
}

function mergeDeviceRegistrationInput(
  current: DeviceRegistrationInput,
  next: DeviceRegistrationInput,
): DeviceRegistrationInput {
  const observedPushToken = next.observedPushToken ?? current.observedPushToken;
  return observedPushToken ? { observedPushToken } : {};
}

function registrationAddsInformation(
  current: DeviceRegistrationInput,
  next: DeviceRegistrationInput,
): boolean {
  return (
    next.observedPushToken !== undefined && next.observedPushToken !== current.observedPushToken
  );
}

function startPendingDeviceRegistration(): void {
  if (activeDeviceRegistration || !pendingDeviceRegistration) {
    return;
  }

  const next = pendingDeviceRegistration;
  pendingDeviceRegistration = null;
  const generation = deviceRegistrationGeneration;
  if (registrationStatus !== "registered") {
    setRegistrationStatus("pending");
  }
  const registration = {
    input: next.input,
    operation: Promise.resolve(),
  };
  activeDeviceRegistration = registration;
  registration.operation = (async () => {
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(registerDevice(next.input, generation)),
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      // Refresh failures leave Live agents' accepted registration intact; preserve registered status.
      // A sign-out or account switch meanwhile owns the status, so an obsolete run leaves it alone.
      if (generation === deviceRegistrationGeneration && registrationStatus !== "registered") {
        setRegistrationStatus("failed");
      }
      logRegistrationError(next.context, squashAtomCommandFailure(result));
    }
    if (activeDeviceRegistration === registration) {
      activeDeviceRegistration = null;
    }
    startPendingDeviceRegistration();
  })();
}

function enqueueDeviceRegistration(input: DeviceRegistrationInput, context: string): void {
  if (
    activeDeviceRegistration &&
    !registrationAddsInformation(activeDeviceRegistration.input, input)
  ) {
    return;
  }

  pendingDeviceRegistration = pendingDeviceRegistration
    ? {
        input: mergeDeviceRegistrationInput(pendingDeviceRegistration.input, input),
        context,
      }
    : { input, context };
  startPendingDeviceRegistration();
}

const registerDevice = Effect.fn("remoteRegistration.registerDevice")(function* (
  input: RegisterDeviceInput = {},
  expectedGeneration = deviceRegistrationGeneration,
) {
  // A build that can't receive pushes (an iOS Personal Team build) has
  // nothing to register, not even a Live Activity.
  if (!canRegisterPushNotifications() || !supportsAgentAwarenessPush()) {
    if (registrationStatus !== "registered") setRegistrationStatus("unknown");
    return;
  }

  const storage = yield* MobileStorage.MobileStorage;
  const preferencesStore = yield* MobilePreferencesStore;
  const [deviceId, storedPreferences] = yield* Effect.all([
    storage.loadOrCreateAgentAwarenessDeviceId.pipe(
      Effect.mapError(
        (cause) =>
          new AgentAwarenessOperationError({
            operation: "load-device-registration-identifier",
            cause,
          }),
      ),
    ),
    preferencesStore.load.pipe(
      Effect.mapError(
        (cause) =>
          new AgentAwarenessOperationError({
            operation: "load-device-registration-preferences",
            cause,
          }),
      ),
    ),
  ]);
  const preferences = { ...storedPreferences, ...input.preferencesOverride };
  if (expectedGeneration !== deviceRegistrationGeneration) return;
  const liveActivitiesEnabled = preferences.liveActivitiesEnabled !== false;
  if (accountId) {
    configureAndroidAgentNotifications(deviceId, accountId, liveActivitiesEnabled);
  }
  const pushToken = yield* permittedPushToken(input.observedPushToken);
  if (expectedGeneration !== deviceRegistrationGeneration) return;
  const liveAgents = readLiveAgentsConfig();
  const account = accountId;
  const platform = Platform.OS === "android" ? "android" : "ios";
  if (!liveAgents || !account) {
    // Nothing can succeed until the missing piece appears; "pending" would
    // otherwise stick forever.
    if (registrationStatus !== "registered") setRegistrationStatus("unknown");
    return;
  }

  const device = {
    deviceId,
    accountId: account,
    platform,
    // Empty without notification permission: the phone gets no alerts, but
    // an iPhone still gets its Live Activity, and its settings still apply.
    pushToken: pushToken ?? "",
    bundleId:
      (platform === "android"
        ? Constants.expoConfig?.android?.package
        : Constants.expoConfig?.ios?.bundleIdentifier
      )?.trim() ?? "",
    apsEnvironment:
      platform === "ios" ? resolveApsEnvironment(Constants.expoConfig?.extra?.appVariant) : "",
    label:
      Constants.deviceName?.trim() ||
      // oxlint-disable-next-line t3code/no-untranslated-copy -- device label stored in Live agents and shown to every client
      (platform === "android" ? "Android device" : "iOS device"),
    liveActivitiesEnabled,
    // Shown on the account's Mobile clients page.
    appVersion: Constants.expoConfig?.version ?? "",
    osVersion: platform === "ios" ? (String(Platform.Version).split(".")[0] ?? "") : "",
  };
  // The record is cleared only on sign-out, so an identical device skips the
  // no-op upsert across launches. The target is included so pointing at a
  // different Live agents database re-registers there.
  const signature = encodeRegistrationSignature([liveAgents.url, liveAgents.database, device]);
  const persisted = yield* storage.loadAgentAwarenessRegistrationRecord.pipe(
    Effect.mapError(
      (cause) => new AgentAwarenessOperationError({ operation: "load-registration-record", cause }),
    ),
    Effect.orElseSucceed(() => null),
  );
  if (expectedGeneration !== deviceRegistrationGeneration) {
    // Signed out while the record loaded — do not resurrect the cleared
    // record or report the previous account's registration as current.
    return;
  }
  // Android registration also silently replays the current card. Collapse
  // foreground bursts, but repair missed pushes on cold start or a return
  // after time away, just like re-registering an iOS activity token.
  const now = yield* Clock.currentTimeMillis;
  const needsAndroidReplay =
    platform === "android" &&
    (androidDeviceReplayedAt === null ||
      now - androidDeviceReplayedAt >= ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS);
  if (persisted?.identity === account && persisted.signature === signature && !needsAndroidReplay) {
    setRegistrationStatus("registered", device.pushToken !== "");
    return;
  }

  // Releasing the previous account's registration after this one would drop it.
  yield* retryPendingAgentAwarenessUnregistration();
  const options = yield* liveAgentsAccountOptions();
  if (expectedGeneration !== deviceRegistrationGeneration) return;
  if (!options) {
    if (registrationStatus !== "registered") setRegistrationStatus("unknown");
    return;
  }
  yield* callLiveAgents(options, (conn) => conn.reducers.registerPushDevice(device));
  if (expectedGeneration !== deviceRegistrationGeneration) {
    // Signed out while the call was in flight: the sign-out path already
    // reset the status and cleared the record for the next account, so a
    // stale success must not overwrite either.
    return;
  }
  if (platform === "android") androidDeviceReplayedAt = yield* Clock.currentTimeMillis;
  setRegistrationStatus("registered", device.pushToken !== "");
  yield* storage.saveAgentAwarenessRegistrationRecord({ identity: account, signature }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logRegistrationError("persist registration record failed", error);
      }),
    ),
  );
});

function ensurePushTokenListener(): void {
  if (pushTokenSubscription || !canRegisterPushNotifications()) {
    return;
  }

  pushTokenSubscription = Notifications.addPushTokenListener((token) => {
    if (
      token.type === Platform.OS &&
      typeof token.data === "string" &&
      token.data.trim().length > 0
    ) {
      enqueueDeviceRegistration(
        { observedPushToken: token.data.trim() },
        "native push token rotation registration failed",
      );
    }
  });
}

// Re-registering on foreground makes Live agents replay the aggregate, fixing
// content that drifted while pushes failed and ending orphaned activities whose
// end push never arrived.
function ensureAppStateListener(): void {
  if (appStateSubscription || !canRegisterPushNotifications()) {
    return;
  }

  appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") {
      return;
    }
    enqueueDeviceRegistration({}, "device registration after app foreground failed");
    runRegistrationInBackground(
      refreshActiveLiveActivityRemoteRegistration(),
      "active live activity reconciliation after app foreground failed",
    );
  });
}

function publishWidget(source: AgentActivityWidgetSource): void {
  if (!canRegisterRemoteLiveActivities()) {
    return;
  }
  publishAgentActivityWidget(source).catch((error: unknown) => {
    logRegistrationError("agent activity widget publish failed", error);
  });
}

// Binaries built before the native dismissEnded method throw here.
function dismissEndedLocalLiveActivities(): void {
  try {
    dismissEndedAgentLiveActivities();
  } catch (error) {
    logRegistrationError("ended live activity cleanup failed", error);
  }
}

function endLocalLiveActivities(context: string): void {
  if (!canRegisterRemoteLiveActivities()) {
    return;
  }
  dismissEndedLocalLiveActivities();
  try {
    for (const activity of getAgentLiveActivities()) {
      activity.end("immediate").catch((error: unknown) => {
        logRegistrationError(context, error);
      });
    }
  } catch (error) {
    logRegistrationError(context, error);
  }
}

export function registerAgentAwarenessConnection(): void {
  if (!canRegisterPushNotifications()) {
    return;
  }

  ensurePushTokenListener();
  ensureAppStateListener();
  enqueueDeviceRegistration({}, "device registration failed");
  runRegistrationInBackground(
    refreshActiveLiveActivityRemoteRegistration(),
    "active live activity registration after environment connection failed",
  );
}

export function refreshAgentAwarenessRegistration() {
  return Effect.suspend(() => {
    const generation = deviceRegistrationGeneration;
    return registerDevice(undefined, generation).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          // Same rationale as the queued path: a failed refresh does not undo an
          // already accepted registration.
          if (generation === deviceRegistrationGeneration && registrationStatus !== "registered") {
            setRegistrationStatus("failed");
          }
          logRegistrationError("device registration refresh failed", error);
        }),
      ),
    );
  });
}

// Re-registers the device so Live agents starts or stops its live cards.
export function updateAgentAwarenessRegistrationPreferences(
  preferencesOverride: Partial<Preferences>,
) {
  return Effect.suspend(() => {
    const generation = deviceRegistrationGeneration;
    return registerDevice({ preferencesOverride }, generation).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (generation === deviceRegistrationGeneration && registrationStatus !== "registered") {
            setRegistrationStatus("failed");
          }
          logRegistrationError("device preference registration refresh failed", error);
        }),
      ),
    );
  });
}

export function __resetAgentAwarenessRemoteRegistrationForTest(): void {
  pendingUnregistrationRetry?.remove();
  pendingUnregistrationRetry = null;
  pushTokenSubscription?.remove();
  pushTokenSubscription = null;
  appStateSubscription?.remove();
  appStateSubscription = null;
  if (activeLiveActivityRegistrationRetry) {
    clearTimeout(activeLiveActivityRegistrationRetry);
    activeLiveActivityRegistrationRetry = null;
  }
  accountId = null;
  deviceRegistrationGeneration++;
  activeDeviceRegistration = null;
  pendingDeviceRegistration = null;
  registrationStatus = "unknown";
  registeredWithPushToken = false;
  androidDeviceReplayedAt = null;
  lastNativePushToken = null;
  nativePushTokenRotations = 0;
  registrationStatusListeners.clear();
  registeredActivityPushTokens.clear();
  releasedActivityPushTokens = [];
  activityPushTokenLocks.clear();
  widgetSnapshotReads = 0;
}

// Runs after sign-out, when the account's token is already gone, so it releases
// this phone's push token and its Live Activity tokens from whichever account
// holds them over a throwaway identity. What it releases is saved first, so a
// phone that signed out offline keeps retrying until Live agents accepts it.
export const unregisterAgentAwarenessDevice = Effect.fn(
  "remoteRegistration.unregisterAgentAwarenessDevice",
)(
  function* () {
    const liveAgents = readLiveAgentsConfig();
    const activityTokens = releasedActivityPushTokens;
    releasedActivityPushTokens = [];
    if (!liveAgents) return;
    const storage = yield* MobileStorage.MobileStorage;
    const pushToken = yield* permittedPushToken();
    const deviceId = yield* storage.loadOrCreateAgentAwarenessDeviceId;
    const earlier = yield* storage.loadAgentAwarenessPendingUnregistration.pipe(
      Effect.orElseSucceed(() => null),
    );
    const pending = {
      deviceId,
      pushTokens: [
        ...new Set([
          ...(earlier?.pushTokens ?? []),
          ...(pushToken ? [pushToken] : []),
          ...activityTokens,
        ]),
      ],
    };
    yield* storage.saveAgentAwarenessPendingUnregistration(pending).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logRegistrationError("persist pending unregistration failed", error);
        }),
      ),
    );
    yield* releaseAgentAwarenessDevice(liveAgents, pending);
  },
  Effect.catch((error) =>
    Effect.sync(() => {
      logRegistrationError("device unregistration failed", error);
    }),
  ),
);

// A signed-out phone's saved unregistration, if one has not landed yet.
const retryPendingAgentAwarenessUnregistration = Effect.fn(
  "remoteRegistration.retryPendingAgentAwarenessUnregistration",
)(function* () {
  const liveAgents = readLiveAgentsConfig();
  if (!liveAgents) return;
  const storage = yield* MobileStorage.MobileStorage;
  const pending = yield* storage.loadAgentAwarenessPendingUnregistration.pipe(
    Effect.mapError(
      (cause) =>
        new AgentAwarenessOperationError({ operation: "load-pending-unregistration", cause }),
    ),
  );
  if (pending) yield* releaseAgentAwarenessDevice(liveAgents, pending);
});

const releaseAgentAwarenessDevice = Effect.fn("remoteRegistration.releaseAgentAwarenessDevice")(
  function* (
    liveAgents: { readonly url: string; readonly database: string | null },
    pending: { readonly deviceId: string; readonly pushTokens: ReadonlyArray<string> },
  ) {
    yield* callLiveAgents(liveAgents, (conn) =>
      Promise.all([
        conn.reducers.unregisterDevice({ deviceId: pending.deviceId }),
        ...pending.pushTokens.map((pushToken) => conn.reducers.unregisterPushToken({ pushToken })),
      ]),
    ).pipe(Effect.tapError(() => Effect.sync(retryPendingUnregistrationOnForeground)));
    pendingUnregistrationRetry?.remove();
    pendingUnregistrationRetry = null;
    const storage = yield* MobileStorage.MobileStorage;
    yield* storage.clearAgentAwarenessPendingUnregistration.pipe(
      Effect.mapError(
        (cause) =>
          new AgentAwarenessOperationError({ operation: "save-pending-unregistration", cause }),
      ),
    );
  },
);

function retryPendingUnregistrationOnForeground(): void {
  if (pendingUnregistrationRetry) return;
  pendingUnregistrationRetry = AppState.addEventListener("change", (state) => {
    // Signed in, the account's registration releases it first.
    if (state !== "active" || accountId !== null) return;
    runRegistrationInBackground(
      retryPendingAgentAwarenessUnregistration(),
      "pending device unregistration retry failed",
    );
  });
}

export const registerLiveActivityPushToken = Effect.fn(
  "remoteRegistration.registerLiveActivityPushToken",
)(function* (input: { readonly activity: LiveActivity<AgentActivityProps> }) {
  if (!canRegisterRemoteLiveActivities()) {
    return false;
  }

  const lock = observeLiveActivityPushTokens(input.activity);
  return yield* lock.withPermit(
    Effect.gen(function* () {
      const activityPushToken = yield* Effect.tryPromise({
        try: () => input.activity.getPushToken(),
        catch: (cause) =>
          new AgentAwarenessOperationError({
            operation: "read-live-activity-push-token",
            cause,
          }),
      });
      if (!activityPushToken) {
        return false;
      }

      return yield* registerLiveActivityPushTokenValue(activityPushToken);
    }),
  );
});

// Observe every token replacement: Live agents otherwise keeps pushing to the old token until APNs rejects it.
function observeLiveActivityPushTokens(
  activity: LiveActivity<AgentActivityProps>,
): Semaphore.Semaphore {
  const activityId = activity.getId();
  const existing = activityPushTokenLocks.get(activityId);
  if (existing) return existing;
  const lock = Semaphore.makeUnsafe(1);
  activityPushTokenLocks.set(activityId, lock);
  activity.addPushTokenListener((event) => {
    if (!event.pushToken) return;
    runRegistrationInBackground(
      lock.withPermit(registerLiveActivityPushTokenValue(event.pushToken)),
      "live activity token listener registration failed",
    );
  });
  return lock;
}

const registerLiveActivityPushTokenValue = Effect.fn(
  "remoteRegistration.registerLiveActivityPushTokenValue",
)(function* (activityPushToken: string) {
  const acceptedAt = registeredActivityPushTokens.get(activityPushToken);
  if (
    acceptedAt !== undefined &&
    (yield* Clock.currentTimeMillis) - acceptedAt < ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS
  ) {
    return true;
  }
  if (accountId === null) {
    return false;
  }
  // Live agents only takes an activity token for a registered device, and
  // sign-in and foreground start both at once.
  const deviceRegistration = activeDeviceRegistration?.operation;
  if (deviceRegistration) yield* Effect.promise(() => deviceRegistration);
  if (registrationStatus !== "registered") {
    return false;
  }
  const storage = yield* MobileStorage.MobileStorage;
  const deviceId = yield* storage.loadOrCreateAgentAwarenessDeviceId.pipe(
    Effect.mapError(
      (cause) =>
        new AgentAwarenessOperationError({
          operation: "load-live-activity-registration-identifier",
          cause,
        }),
    ),
  );
  const options = yield* liveAgentsAccountOptions();
  if (!options) return false;
  yield* callLiveAgents(options, (conn) =>
    conn.reducers.registerLiveActivity({ deviceId, activityPushToken }),
  );
  registeredActivityPushTokens.set(activityPushToken, yield* Clock.currentTimeMillis);
  return true;
});

function scheduleActiveLiveActivityRegistrationRetry(): void {
  if (activeLiveActivityRegistrationRetry || accountId === null) {
    return;
  }

  activeLiveActivityRegistrationRetry = setTimeout(() => {
    activeLiveActivityRegistrationRetry = null;
    runRegistrationInBackground(
      refreshActiveLiveActivityRemoteRegistration(),
      "active live activity token retry failed",
    );
  }, REMOTE_ACTIVITY_REGISTRATION_RETRY_MS);
}

export const refreshActiveLiveActivityRemoteRegistration = Effect.fn(
  "remoteRegistration.refreshActiveLiveActivityRemoteRegistration",
)(function* () {
  if (!canRegisterRemoteLiveActivities() || accountId === null) {
    return;
  }

  // The home-screen widget has no push path of its own, so every foreground
  // refresh repaints it from one snapshot read. Yields undefined once the
  // account changed or a newer read started, so a stale result is never
  // shown or primed.
  const generation = deviceRegistrationGeneration;
  const isCurrentAccount = () => accountId !== null && deviceRegistrationGeneration === generation;
  let read = 0;
  const isNewestRead = () => isCurrentAccount() && read === widgetSnapshotReads;
  const refreshWidget = Effect.gen(function* () {
    // An obsolete refresh must not supersede the current account's read.
    if (!isCurrentAccount()) {
      return undefined;
    }
    read = ++widgetSnapshotReads;
    const snapshot = yield* readAgentActivitySnapshot();
    if (!isNewestRead()) {
      return undefined;
    }
    if (snapshot) {
      publishWidget({ kind: "snapshot", aggregate: snapshot.aggregate });
    } else {
      publishWidget({ kind: "unavailable" });
    }
    return { snapshot };
  });

  dismissEndedLocalLiveActivities();
  let activities = yield* Effect.try({
    try: () => getAgentLiveActivities(),
    catch: (cause) =>
      new AgentAwarenessOperationError({
        operation: "list-active-live-activities",
        cause,
      }),
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logRegistrationError("active live activity lookup failed", error);
        return [] as ReadonlyArray<LiveActivity<AgentActivityProps>>;
      }),
    ),
  );

  // Live agents tracks exactly one card per device; if concurrent arming ever
  // produced extras, end them so only one keeps receiving updates.
  const hadActivities = activities.length > 0;
  if (activities.length > 1) {
    for (const extra of activities.slice(1)) {
      extra.end("immediate").catch((error: unknown) => {
        logRegistrationError("duplicate live activity cleanup failed", error);
      });
    }
    activities = activities.slice(0, 1);
  }

  // Activities are only created in the foreground: background push-to-start
  // proved too unreliable to hand the token over. Live agents is asked what the
  // card would show first, so an idle open never creates an empty card.
  if (!hadActivities) {
    const widgetRead = yield* refreshWidget;
    if (!widgetRead) {
      return;
    }
    const { snapshot } = widgetRead;
    const preferencesStore = yield* MobilePreferencesStore;
    const preferences = yield* preferencesStore.load.pipe(
      Effect.mapError(
        (cause) =>
          new AgentAwarenessOperationError({
            operation: "load-live-activity-prime-preferences",
            cause,
          }),
      ),
      Effect.orElseSucceed(() => null),
    );
    // A sign-out, account switch, or newer read during the preference read
    // makes this snapshot stale; priming now could bring old rows back.
    if (!isNewestRead()) {
      return;
    }
    // The toggle defaults to on: an unset preference (fresh install) must
    // prime, so only an explicit false blocks it.
    if (preferences?.liveActivitiesEnabled !== false) {
      // The snapshot and preference reads yield; an arm-on-send may have
      // created the card in the meantime. Re-check so two cards are never started.
      const armedMeanwhile = yield* Effect.try({
        try: () => getAgentLiveActivities(),
        catch: () => [] as ReadonlyArray<LiveActivity<AgentActivityProps>>,
      }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LiveActivity<AgentActivityProps>>));
      if (armedMeanwhile.length > 0) {
        activities = [...armedMeanwhile];
      } else if (snapshot?.aggregate && snapshot.aggregate.activeCount > 0) {
        const aggregate = snapshot.aggregate;
        const primed = yield* Effect.try({
          try: () =>
            startAgentLiveActivity(
              {
                text: agentActivityText(
                  Math.max(aggregate.activeCount, aggregate.activities.length),
                  m,
                ),
                title: aggregate.title,
                subtitle: aggregate.subtitle,
                activeCount: aggregate.activeCount,
                updatedAt: aggregate.updatedAt,
                activities: aggregate.activities,
              },
              liveActivityStaleDate(),
            ),
          catch: (cause) =>
            new AgentAwarenessOperationError({
              operation: "prime-live-activity",
              cause,
            }),
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              logRegistrationError("live activity priming failed", error);
              return null;
            }),
          ),
        );
        if (primed) {
          activities = [primed];
        }
      }
    }
  }

  const registrationResults = yield* Effect.forEach(activities, (activity) =>
    registerLiveActivityPushToken({ activity }).pipe(
      Effect.map((registered) => !registered),
      Effect.catch((error) =>
        Effect.sync(() => {
          logRegistrationError("active live activity token registration failed", error);
          return true;
        }),
      ),
    ),
  );

  if (registrationResults.some(Boolean)) {
    scheduleActiveLiveActivityRegistrationRetry();
  }

  // An existing card keeps its push token registered without waiting on
  // Live agents; the widget still repaints afterwards.
  if (hadActivities) {
    yield* refreshWidget;
  }
});
