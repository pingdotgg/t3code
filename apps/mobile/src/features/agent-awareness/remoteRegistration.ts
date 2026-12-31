import { type LiveActivity } from "expo-widgets";
import {
  configureAndroidAgentNotifications,
  clearAndroidAgentNotifications,
} from "./androidNotifications";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { AppState, Platform } from "react-native";
import { getMessages, msg } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type RelayDeviceRegistrationRequest,
  type RelayAgentActivitySnapshotResponse,
  type RelayLiveActivityRegistrationRequest,
} from "@t3tools/contracts/relay";
import { findErrorTraceId } from "@t3tools/client-runtime/errors";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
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
import { makeRelayDeviceRegistrationRequest, resolveApsEnvironment } from "./registrationPayload";

const REMOTE_ACTIVITY_REGISTRATION_RETRY_MS = 15_000;
// Leaves time to end the card before iOS suspends a backgrounded app.
const BACKGROUND_ACTIVITY_REGISTRATION_TIMEOUT = "3 seconds";

const AgentAwarenessOperation = Schema.Literals([
  "read-notification-permissions",
  "read-native-push-token",
  "read-device-registration-relay-token",
  "read-device-unregistration-relay-token",
  "read-live-activity-registration-relay-token",
  "load-device-registration-identifier",
  "load-device-registration-preferences",
  "load-device-unregistration-identifier",
  "read-live-activity-push-token",
  "load-live-activity-registration-identifier",
  "list-active-live-activities",
  "load-live-activity-prime-preferences",
  "prime-live-activity",
  "clear-registration-record",
  "end-unregistered-live-activity",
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

export type AgentAwarenessRegistrationError =
  | AgentAwarenessOperationError
  | ManagedRelay.ManagedRelayClientError;

export type AgentAwarenessRegistrationServices =
  | ManagedRelay.ManagedRelayClient
  | MobileStorage.MobileStorage
  | MobilePreferencesStore;

// ActivityKit returns new wrappers per id; serialize by id to prevent stale-token registration.
const activityPushTokenLocks = new Map<string, Semaphore.Semaphore>();
const unregisteredStartedLiveActivities = new Map<string, LiveActivity<AgentActivityProps>>();
const endedUnregisteredLiveActivityIds = new Set<string>();
const liveActivityRegistrationWaiters = new Map<string, Deferred.Deferred<void>>();
// Cards whose background budget ran out while a registration held their token lock.
const liveActivityEndsLeftToLockHolder = new Set<string>();
// Each accepted registration replays the relay aggregate, repairing drifted or orphaned activities.
const ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS = 60_000;
// Match the relay's STALE_AFTER_SECONDS so activities expire even if registration fails.
const LIVE_ACTIVITY_STALE_AFTER_MS = 10 * 60_000;
const liveActivityStaleDate = () => new Date(Date.now() + LIVE_ACTIVITY_STALE_AFTER_MS);
const registeredActivityPushTokens = new Map<string, number>();
// Refreshes can overlap (sign-in, foreground, retry); only the newest read may
// repaint, so a slow older response never overwrites newer rows.
let widgetSnapshotReads = 0;
let androidDeviceReplayedAt: number | null = null;
let lastNativePushToken: string | null = null;
let registeredWithPushToken = false;
let nativePushTokenRotations = 0;
let pushTokenSubscription: { remove: () => void } | null = null;
let appStateSubscription: { remove: () => void } | null = null;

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
// the relay can deliver notifications.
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
let relayTokenProvider: (() => Promise<string | null>) | null = null;
let relayTokenProviderIdentity: string | null = null;
let deviceRegistrationGeneration = 0;
// Queued, settings and Live Activity registrations each read preferences, then send. Holding one
// permit from read to send keeps an older read from reaching the relay after a newer one.
let deviceRegistrationSendLock = Semaphore.makeUnsafe(1);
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
  /** Send even when the saved record matches, because the relay reported the device missing. */
  readonly force?: boolean;
}

function mergeAgentAwarenessRegistrationPreferences(
  stored: Preferences,
  override: Partial<Preferences> | undefined,
): Preferences {
  return { ...stored, ...override };
}

function readRelayConfig(): { readonly url: string } | null {
  const relayUrl = resolveCloudPublicConfig().relay.url;
  if (!relayUrl) {
    return null;
  }

  return { url: relayUrl };
}

function canRegisterRemoteLiveActivities(): boolean {
  return Platform.OS === "ios";
}

function canRegisterPushNotifications(): boolean {
  return Platform.OS === "ios" || Platform.OS === "android";
}

function shouldRegisterAgentAwarenessDeviceForProvider(
  previousIdentity: string | null,
  identity: string | undefined,
): boolean {
  return identity === undefined || identity !== previousIdentity;
}

export function setAgentAwarenessRelayTokenProvider(
  provider: (() => Promise<string | null>) | null,
  identity?: string,
): void {
  const isExistingIdentity =
    provider !== null &&
    !shouldRegisterAgentAwarenessDeviceForProvider(relayTokenProviderIdentity, identity);
  if (!isExistingIdentity) {
    // An unset JS identity may mean remount; native configure checks the persisted account on cold start.
    if (relayTokenProviderIdentity && identity !== relayTokenProviderIdentity) {
      clearAndroidAgentNotifications();
    }
    if (provider) {
      publishWidget({ kind: "loading" });
    }
    androidDeviceReplayedAt = null;
    deviceRegistrationGeneration++;
    activeDeviceRegistration = null;
    pendingDeviceRegistration = null;
    registeredActivityPushTokens.clear();
  }
  relayTokenProvider = provider;
  relayTokenProviderIdentity = provider ? (identity ?? null) : null;
  if (!provider) {
    clearAndroidAgentNotifications();
    pushTokenSubscription?.remove();
    pushTokenSubscription = null;
    appStateSubscription?.remove();
    appStateSubscription = null;
    if (activeLiveActivityRegistrationRetry) {
      clearTimeout(activeLiveActivityRegistrationRetry);
      activeLiveActivityRegistrationRetry = null;
    }
    // Signed-out activities would be orphaned because the relay can no longer update or end them.
    endLocalLiveActivities("live activity cleanup after cloud sign-out failed");
    publishWidget({ kind: "signed-out" });
    setRegistrationStatus("unknown");
    void clearAgentAwarenessRegistrationRecord().catch((error: unknown) => {
      logRegistrationError("clear registration record on sign-out failed", error);
    });
    return;
  }
  ensurePushTokenListener();
  ensureAppStateListener();
  runRegistrationInBackground(
    refreshActiveLiveActivityRemoteRegistration(),
    "active live activity registration after cloud sign-in failed",
  );
  if (isExistingIdentity) {
    if (registrationStatus !== "registered") {
      enqueueDeviceRegistration({}, "device registration retry after cloud session refresh failed");
    }
    return;
  }
  enqueueDeviceRegistration({}, "device registration after cloud sign-in failed");
}

// Provider remounts retain a valid relay registration; teardown must preserve it and lock-screen activities.
export function releaseAgentAwarenessRelayTokenProvider(): void {
  relayTokenProvider = null;
  relayTokenProviderIdentity = null;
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

function iosMajorVersion(): number {
  const version = Platform.Version;
  if (typeof version === "number") {
    return Math.floor(version);
  }
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  return Number.isFinite(major) ? major : 18;
}

const nativePushTokenRegistration = Effect.fn("remoteRegistration.nativePushTokenRegistration")(
  function* (observedPushToken?: string) {
    if (!canRegisterPushNotifications() || !supportsAgentAwarenessPush()) {
      return { notificationsEnabled: false, pushToken: null, notificationPermissionGranted: false };
    }
    const permissions = yield* Effect.tryPromise({
      try: () => Notifications.getPermissionsAsync(),
      catch: (cause) =>
        new AgentAwarenessOperationError({
          operation: "read-notification-permissions",
          cause,
        }),
    });
    // Android FCM data delivery is independent of notification presentation permission.
    if (!permissions.granted && Platform.OS !== "android") {
      return { notificationsEnabled: false, pushToken: null, notificationPermissionGranted: false };
    }
    const alertsEnabled =
      permissions.granted &&
      (Platform.OS === "android" && Number(Platform.Version) >= 26
        ? yield* Effect.tryPromise({
            try: () => Notifications.getNotificationChannelAsync("agent-alerts"),
            catch: (cause) =>
              new AgentAwarenessOperationError({
                operation: "read-notification-permissions",
                cause,
              }),
          }).pipe(
            Effect.map((channel) => channel?.importance !== Notifications.AndroidImportance.NONE),
            Effect.orElseSucceed(() => false),
          )
        : true);
    if (observedPushToken) {
      lastNativePushToken = observedPushToken;
      nativePushTokenRotations++;
      return {
        notificationsEnabled: alertsEnabled,
        pushToken: observedPushToken,
        notificationPermissionGranted: permissions.granted,
      };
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
    const pushToken = lastNativePushToken;
    // A missing token must not disable notifications the relay accepted.
    return {
      notificationsEnabled: alertsEnabled,
      pushToken,
      notificationPermissionGranted: permissions.granted,
    };
  },
);

const relayToken = Effect.fn("remoteRegistration.relayToken")(function* (
  operation: "read-device-registration-relay-token" | "read-live-activity-registration-relay-token",
) {
  const provider = relayTokenProvider;
  if (!provider) {
    return null;
  }
  return yield* Effect.tryPromise({
    try: provider,
    catch: (cause) => new AgentAwarenessOperationError({ operation, cause }),
  });
});

function registrationSignature(body: RelayDeviceRegistrationRequest): string {
  return [
    body.deviceId,
    body.pushToken ?? "",
    body.bundleId ?? "",
    body.apsEnvironment ?? "",
    body.appVersion ?? "",
    body.label,
    body.platform,
    body.iosMajorVersion,
    body.androidApiLevel,
    body.preferences.notificationsEnabled,
    body.preferences.liveActivitiesEnabled,
    body.preferences.notifyOnApproval,
    body.preferences.notifyOnInput,
    body.preferences.notifyOnCompletion,
    body.preferences.notifyOnFailure,
  ].join("|");
}

const registerDeviceWithRelay = Effect.fn("remoteRegistration.registerDeviceWithRelay")(function* (
  body: RelayDeviceRegistrationRequest,
  expectedGeneration: number,
  force = false,
): Effect.fn.Return<void, AgentAwarenessRegistrationError, AgentAwarenessRegistrationServices> {
  if (expectedGeneration !== deviceRegistrationGeneration) {
    return;
  }
  const relayConfig = readRelayConfig();
  if (!relayConfig) {
    setRegistrationStatus("unknown");
    return;
  }
  const token = yield* relayToken("read-device-registration-relay-token");
  if (expectedGeneration !== deviceRegistrationGeneration) {
    return;
  }
  if (!token) {
    setRegistrationStatus("unknown");
    return;
  }

  const identity = relayTokenProviderIdentity ?? "";
  const storage = yield* MobileStorage.MobileStorage;
  // undefined: the record could not be read, so it may still hold an older signature.
  const persisted = yield* storage.loadAgentAwarenessRegistrationRecord.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (expectedGeneration !== deviceRegistrationGeneration) {
    // Signed out while the record loaded — do not resurrect the cleared
    // record or report the previous account's registration as current.
    return;
  }
  const payload = body;
  const signature = `${relayConfig.url}|${registrationSignature(payload)}`;
  // Android registration also silently replays the current card. Collapse
  // foreground bursts, but repair missed pushes on cold start or a return
  // after time away, just like re-registering an iOS activity token.
  const now = yield* Clock.currentTimeMillis;
  const needsAndroidReplay =
    body.platform === "android" &&
    (androidDeviceReplayedAt === null ||
      now - androidDeviceReplayedAt >= ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS);
  if (
    !force &&
    persisted &&
    persisted.identity === identity &&
    persisted.signature === signature &&
    !needsAndroidReplay
  ) {
    setRegistrationStatus("registered", Boolean(payload.pushToken));
    return;
  }

  if (persisted === undefined || (persisted && persisted.signature !== signature)) {
    // The relay can commit a send whose response is lost, so the saved record may no longer be
    // what it holds. Sending without clearing it could later skip a needed send.
    yield* storage.clearAgentAwarenessRegistrationRecord.pipe(
      Effect.catch((cause) =>
        expectedGeneration === deviceRegistrationGeneration
          ? Effect.fail(
              new AgentAwarenessOperationError({ operation: "clear-registration-record", cause }),
            )
          : Effect.void,
      ),
    );
    if (expectedGeneration !== deviceRegistrationGeneration) return;
  }
  const client = yield* ManagedRelay.ManagedRelayClient;
  yield* client.registerDevice({
    clerkToken: token,
    payload,
  });
  if (expectedGeneration !== deviceRegistrationGeneration) {
    // Signed out while the request was in flight: the sign-out path already
    // reset the status and cleared the record for the next account, so a
    // stale success must not overwrite either.
    return;
  }
  if (body.platform === "android") androidDeviceReplayedAt = yield* Clock.currentTimeMillis;
  setRegistrationStatus("registered", Boolean(payload.pushToken));
  yield* storage.saveAgentAwarenessRegistrationRecord({ identity, signature }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logRegistrationError("persist registration record failed", error);
      }),
    ),
  );
});

const unregisterDeviceWithRelay = Effect.fn("remoteRegistration.unregisterDeviceWithRelay")(
  function* (input: {
    readonly deviceId: string;
    readonly tokenProvider: () => Promise<string | null>;
  }): Effect.fn.Return<void, AgentAwarenessRegistrationError, ManagedRelay.ManagedRelayClient> {
    if (!readRelayConfig()) return;
    const token = yield* Effect.tryPromise({
      try: input.tokenProvider,
      catch: (cause) =>
        new AgentAwarenessOperationError({
          operation: "read-device-unregistration-relay-token",
          cause,
        }),
    });
    if (!token) {
      return;
    }

    const client = yield* ManagedRelay.ManagedRelayClient;
    yield* client.unregisterDevice({
      clerkToken: token,
      deviceId: input.deviceId,
    });
  },
);

function environmentPublishesAgentActivity(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .agentActivityPublishing !== false
  );
}

export function armAgentAwarenessLiveActivityForLocalWork(input: {
  readonly environmentId: EnvironmentId;
  readonly threadTitle: string;
  readonly projectTitle: string;
}): void {
  if (!canRegisterRemoteLiveActivities() || !relayTokenProvider) {
    return;
  }
  if (!environmentPublishesAgentActivity(input.environmentId)) {
    return;
  }
  void loadPreferences()
    .catch(() => null)
    .then((preferences) => {
      if (preferences?.liveActivitiesEnabled === false) {
        return;
      }
      void armAgentAwarenessLiveActivityForLocalWorkNow(input);
    });
}

async function armAgentAwarenessLiveActivityForLocalWorkNow(input: {
  readonly threadTitle: string;
  readonly projectTitle: string;
}): Promise<void> {
  try {
    const m = await getMessages();
    if (getAgentLiveActivities().length > 0) {
      return;
    }
    const nowIso = new Date(Date.now()).toISOString();
    const activity = startTrackedAgentLiveActivity(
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
    // The first read can precede token issuance; retry if the listener does not register it.
    runRegistrationInBackground(
      registerLiveActivityPushToken({ activity }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            logRegistrationError("live activity arming after local task start failed", error);
            return false;
          }),
        ),
        Effect.map((registered) => {
          if (!registered) {
            scheduleActiveLiveActivityRegistrationRetry();
          }
        }),
      ),
      "live activity arming after local task start failed",
    );
  } catch (error) {
    logRegistrationError("live activity arming failed", error);
  }
}

function startTrackedAgentLiveActivity(
  props: AgentActivityProps,
  staleDate: Date,
): LiveActivity<AgentActivityProps> | null {
  const activity = startAgentLiveActivity(props, staleDate);
  if (activity) {
    unregisteredStartedLiveActivities.set(activity.getId(), activity);
  }
  return activity;
}

const readAgentActivitySnapshot: () => Effect.Effect<
  RelayAgentActivitySnapshotResponse | null,
  never,
  ManagedRelay.ManagedRelayClient
> = Effect.fn("remoteRegistration.readAgentActivitySnapshot")(
  function* () {
    if (!readRelayConfig()) return null;
    const token = yield* relayToken("read-live-activity-registration-relay-token");
    if (!token) {
      return null;
    }
    const client = yield* ManagedRelay.ManagedRelayClient;
    return yield* client.getAgentActivitySnapshot({ clerkToken: token });
  },
  Effect.catch((error) =>
    Effect.sync(() => {
      logRegistrationError("agent activity snapshot read failed", error);
      return null;
    }),
  ),
);

const registerLiveActivityWithRelay = Effect.fn("remoteRegistration.registerLiveActivityWithRelay")(
  function* (
    body: RelayLiveActivityRegistrationRequest,
  ): Effect.fn.Return<boolean, AgentAwarenessRegistrationError, ManagedRelay.ManagedRelayClient> {
    if (!readRelayConfig()) return false;
    const token = yield* relayToken("read-live-activity-registration-relay-token");
    if (!token) {
      return false;
    }

    const client = yield* ManagedRelay.ManagedRelayClient;
    yield* client.registerLiveActivity({
      clerkToken: token,
      payload: body,
    });
    return true;
  },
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
      // Refresh failures leave the relay's accepted registration intact; preserve registered status.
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
): Effect.fn.Return<void, AgentAwarenessRegistrationError, AgentAwarenessRegistrationServices> {
  if (!canRegisterPushNotifications()) {
    return;
  }

  const storage = yield* MobileStorage.MobileStorage;
  const preferencesStore = yield* MobilePreferencesStore;
  const deviceId = yield* storage.loadOrCreateAgentAwarenessDeviceId.pipe(
    Effect.mapError(
      (cause) =>
        new AgentAwarenessOperationError({
          operation: "load-device-registration-identifier",
          cause,
        }),
    ),
  );
  if (expectedGeneration !== deviceRegistrationGeneration) return;
  const pushTokenRegistration = yield* nativePushTokenRegistration(input?.observedPushToken);
  const bundleId =
    Platform.OS === "android"
      ? Constants.expoConfig?.android?.package?.trim()
      : Constants.expoConfig?.ios?.bundleIdentifier?.trim();
  yield* deviceRegistrationSendLock.withPermit(
    Effect.gen(function* () {
      const storedPreferences = yield* preferencesStore.load.pipe(
        Effect.mapError(
          (cause) =>
            new AgentAwarenessOperationError({
              operation: "load-device-registration-preferences",
              cause,
            }),
        ),
      );
      const preferences = mergeAgentAwarenessRegistrationPreferences(
        storedPreferences,
        input.preferencesOverride,
      );
      if (expectedGeneration !== deviceRegistrationGeneration) return;
      if (relayTokenProvider && relayTokenProviderIdentity) {
        configureAndroidAgentNotifications(
          deviceId,
          relayTokenProviderIdentity,
          preferences.liveActivitiesEnabled !== false,
        );
      }
      yield* registerDeviceWithRelay(
        makeRelayDeviceRegistrationRequest({
          deviceId,
          label:
            Constants.deviceName?.trim() ||
            // oxlint-disable-next-line t3code/no-untranslated-copy -- device label stored on the relay and shown to every client
            (Platform.OS === "android" ? "Android device" : "iOS device"),
          ...(Platform.OS === "android"
            ? {
                platform: "android" as const,
                androidApiLevel: Number(Platform.Version),
                notificationPermissionGranted: pushTokenRegistration.notificationPermissionGranted,
              }
            : { platform: "ios" as const, iosMajorVersion: iosMajorVersion() }),
          appVersion: Constants.expoConfig?.version,
          ...(bundleId ? { bundleId } : {}),
          ...(Platform.OS === "ios"
            ? { apsEnvironment: resolveApsEnvironment(Constants.expoConfig?.extra?.appVariant) }
            : {}),
          ...(pushTokenRegistration.pushToken
            ? { pushToken: pushTokenRegistration.pushToken }
            : {}),
          notificationsEnabled: pushTokenRegistration.notificationsEnabled,
          preferences,
        }),
        expectedGeneration,
        input.force,
      );
    }),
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

function ensureAppStateListener(): void {
  if (appStateSubscription || !canRegisterPushNotifications()) {
    return;
  }

  appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state === "background") {
      // The retry would try to start a card, which iOS only allows in the foreground.
      if (activeLiveActivityRegistrationRetry) {
        clearTimeout(activeLiveActivityRegistrationRetry);
        activeLiveActivityRegistrationRetry = null;
      }
      runRegistrationInBackground(
        endUnregisteredStartedLiveActivities(),
        "unregistered live activity cleanup after app background failed",
      );
      return;
    }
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
  unregisteredStartedLiveActivities.clear();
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

export function refreshAgentAwarenessRegistration(): Effect.Effect<
  void,
  never,
  AgentAwarenessRegistrationServices
> {
  return Effect.suspend(() => {
    const generation = deviceRegistrationGeneration;
    return registerDevice(undefined, generation).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (generation === deviceRegistrationGeneration && registrationStatus !== "registered") {
            setRegistrationStatus("failed");
          }
          logRegistrationError("device registration refresh failed", error);
        }),
      ),
    );
  });
}

export function updateAgentAwarenessRegistrationPreferences(
  preferencesOverride: Partial<Preferences>,
): Effect.Effect<void, AgentAwarenessRegistrationError, AgentAwarenessRegistrationServices> {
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
  pushTokenSubscription?.remove();
  pushTokenSubscription = null;
  appStateSubscription?.remove();
  appStateSubscription = null;
  if (activeLiveActivityRegistrationRetry) {
    clearTimeout(activeLiveActivityRegistrationRetry);
    activeLiveActivityRegistrationRetry = null;
  }
  relayTokenProvider = null;
  relayTokenProviderIdentity = null;
  deviceRegistrationGeneration++;
  deviceRegistrationSendLock = Semaphore.makeUnsafe(1);
  activeDeviceRegistration = null;
  pendingDeviceRegistration = null;
  registrationStatus = "unknown";
  registeredWithPushToken = false;
  androidDeviceReplayedAt = null;
  lastNativePushToken = null;
  nativePushTokenRotations = 0;
  registrationStatusListeners.clear();
  registeredActivityPushTokens.clear();
  activityPushTokenLocks.clear();
  unregisteredStartedLiveActivities.clear();
  endedUnregisteredLiveActivityIds.clear();
  liveActivityRegistrationWaiters.clear();
  liveActivityEndsLeftToLockHolder.clear();
  widgetSnapshotReads = 0;
}

export const unregisterAgentAwarenessDeviceForCurrentUser: (
  tokenProvider: () => Promise<string | null>,
) => Effect.Effect<void, never, AgentAwarenessRegistrationServices> = Effect.fn(
  "remoteRegistration.unregisterAgentAwarenessDeviceForCurrentUser",
)(
  function* (tokenProvider: () => Promise<string | null>) {
    const storage = yield* MobileStorage.MobileStorage;
    const deviceId = yield* storage.loadAgentAwarenessDeviceId.pipe(
      Effect.mapError(
        (cause) =>
          new AgentAwarenessOperationError({
            operation: "load-device-unregistration-identifier",
            cause,
          }),
      ),
    );
    if (!deviceId) {
      return;
    }
    yield* unregisterDeviceWithRelay({ deviceId, tokenProvider });
  },
  Effect.catch((error) =>
    Effect.sync(() => {
      logRegistrationError("device unregistration failed", error);
    }),
  ),
);

export const registerLiveActivityPushToken = Effect.fn(
  "remoteRegistration.registerLiveActivityPushToken",
)(function* (input: {
  readonly activity: LiveActivity<AgentActivityProps>;
}): Effect.fn.Return<boolean, AgentAwarenessRegistrationError, AgentAwarenessRegistrationServices> {
  if (!canRegisterRemoteLiveActivities()) {
    return false;
  }

  const lock = observeLiveActivityPushTokens(input.activity);
  return yield* lock.withPermit(
    registerCurrentLiveActivityPushToken(input.activity).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && exit.value
          ? Effect.void
          : endLiveActivityLeftToLockHolder(input.activity.getId(), input.activity),
      ),
    ),
  );
});

// Callers hold the activity's token lock.
const registerCurrentLiveActivityPushToken = Effect.fn(
  "remoteRegistration.registerCurrentLiveActivityPushToken",
)(function* (
  activity: LiveActivity<AgentActivityProps>,
): Effect.fn.Return<boolean, AgentAwarenessRegistrationError, AgentAwarenessRegistrationServices> {
  const activityPushToken = yield* Effect.tryPromise({
    try: () => activity.getPushToken(),
    catch: (cause) =>
      new AgentAwarenessOperationError({
        operation: "read-live-activity-push-token",
        cause,
      }),
  });
  if (!activityPushToken) {
    return false;
  }

  return yield* registerLiveActivityPushTokenValue({
    activityId: activity.getId(),
    activityPushToken,
  });
});

// Observe every token replacement: the relay otherwise keeps pushing to the old token until APNs rejects it.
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
    const activityPushToken = event.pushToken;
    runRegistrationInBackground(
      lock.withPermit(
        Effect.gen(function* () {
          // A queued token for a card the cleanup ended would replace a newer card's.
          if (endedUnregisteredLiveActivityIds.has(activityId)) return;
          const registered = yield* registerLiveActivityPushTokenValue({
            activityId,
            activityPushToken,
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                logRegistrationError("live activity token listener registration failed", error);
                return false;
              }),
            ),
          );
          // The background cleanup may have given up waiting for this registration.
          if (!registered) {
            yield* endLiveActivityLeftToLockHolder(activityId, activity);
          }
        }),
      ),
      "live activity token listener registration failed",
    );
  });
  return lock;
}

// An unregistered card cannot receive an end push after iOS suspends the app.
const endUnregisteredStartedLiveActivities = Effect.fn(
  "remoteRegistration.endUnregisteredStartedLiveActivities",
)(function* (): Effect.fn.Return<void, never, AgentAwarenessRegistrationServices> {
  yield* Effect.forEach(
    [...unregisteredStartedLiveActivities],
    ([activityId, activity]) => endUnregisteredStartedLiveActivity(activityId, activity),
    { concurrency: "unbounded", discard: true },
  );
});

const endUnregisteredStartedLiveActivity = Effect.fn(
  "remoteRegistration.endUnregisteredStartedLiveActivity",
)(function* (
  activityId: string,
  activity: LiveActivity<AgentActivityProps>,
): Effect.fn.Return<void, never, AgentAwarenessRegistrationServices> {
  const lock = observeLiveActivityPushTokens(activity);
  const registered = yield* Deferred.make<void>();
  liveActivityRegistrationWaiters.set(activityId, registered);
  // Fork the token probe outside the timeout so expiring the wait cannot interrupt an in-flight
  // relay request and release the lock before that request settles.
  if (canRegisterRemoteLiveActivities()) {
    yield* Effect.forkDetach(
      lock.withPermit(
        Effect.gen(function* () {
          if (
            endedUnregisteredLiveActivityIds.has(activityId) ||
            !unregisteredStartedLiveActivities.has(activityId)
          ) {
            return;
          }
          const ok = yield* registerCurrentLiveActivityPushToken(activity).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                logRegistrationError("unregistered live activity registration failed", error);
                return false;
              }),
            ),
          );
          if (!ok) {
            yield* endLiveActivityLeftToLockHolder(activityId, activity);
          }
        }),
      ),
      { startImmediately: true },
    );
  }
  yield* Effect.gen(function* () {
    if (!unregisteredStartedLiveActivities.has(activityId)) return;
    // ActivityKit may not have issued the token yet; the probe or listener can still register it.
    yield* Deferred.await(registered);
  }).pipe(
    Effect.timeout(BACKGROUND_ACTIVITY_REGISTRATION_TIMEOUT),
    Effect.catch((error) =>
      Effect.sync(() => {
        logRegistrationError("unregistered live activity registration failed", error);
      }),
    ),
    Effect.ensuring(Effect.sync(() => liveActivityRegistrationWaiters.delete(activityId))),
  );
  // The relay keeps one token per device, so a card must not end while its registration is in
  // flight: the late token would replace a newer card's. A holder that fails ends the card itself.
  liveActivityEndsLeftToLockHolder.add(activityId);
  const ended = yield* lock.withPermitsIfAvailable(1)(
    endUnregisteredLiveActivityInBackground(activityId, activity),
  );
  if (Option.isSome(ended)) {
    liveActivityEndsLeftToLockHolder.delete(activityId);
  }
});

// Only once the cleanup's budget has run out may a failed registration end its card.
function endLiveActivityLeftToLockHolder(
  activityId: string,
  activity: LiveActivity<AgentActivityProps>,
): Effect.Effect<void> {
  return Effect.suspend(() =>
    liveActivityEndsLeftToLockHolder.delete(activityId)
      ? endUnregisteredLiveActivityInBackground(activityId, activity)
      : Effect.void,
  );
}

// Callers hold the activity's token lock.
const endUnregisteredLiveActivityInBackground = Effect.fn(
  "remoteRegistration.endUnregisteredLiveActivityInBackground",
)(function* (activityId: string, activity: LiveActivity<AgentActivityProps>) {
  // Back in the foreground the refresh keeps registering the card instead.
  if (
    !unregisteredStartedLiveActivities.has(activityId) ||
    AppState.currentState !== "background"
  ) {
    return;
  }
  yield* Effect.tryPromise({
    try: () => activity.end("immediate"),
    catch: (cause) =>
      new AgentAwarenessOperationError({ operation: "end-unregistered-live-activity", cause }),
  }).pipe(
    Effect.match({
      onFailure: (error) => {
        logRegistrationError("unregistered live activity cleanup failed", error);
      },
      onSuccess: () => {
        unregisteredStartedLiveActivities.delete(activityId);
        endedUnregisteredLiveActivityIds.add(activityId);
      },
    }),
  );
});

const registerLiveActivityPushTokenValue = Effect.fn(
  "remoteRegistration.registerLiveActivityPushTokenValue",
)(function* (input: {
  readonly activityId: string;
  readonly activityPushToken: string;
}): Effect.fn.Return<boolean, AgentAwarenessRegistrationError, AgentAwarenessRegistrationServices> {
  const acceptedAt = registeredActivityPushTokens.get(input.activityPushToken);
  if (
    acceptedAt !== undefined &&
    (yield* Clock.currentTimeMillis) - acceptedAt < ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS
  ) {
    yield* markLiveActivityRegistered(input.activityId);
    return true;
  }
  const generation = deviceRegistrationGeneration;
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
  const register = registerLiveActivityWithRelay({
    deviceId,
    activityPushToken: input.activityPushToken,
  });
  const registered = yield* register.pipe(
    // The relay pruned this device, so the saved record no longer proves it is registered.
    // A sign-out or account switch meanwhile must not re-send this token under the new account.
    Effect.catchIf(ManagedRelay.isDeviceNotRegisteredError, (error) =>
      generation !== deviceRegistrationGeneration
        ? Effect.fail(error)
        : registerDevice({ force: true }, generation).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                generation === deviceRegistrationGeneration ? register : Effect.fail(error),
              ),
            ),
          ),
    ),
  );
  if (registered) {
    registeredActivityPushTokens.set(input.activityPushToken, yield* Clock.currentTimeMillis);
    yield* markLiveActivityRegistered(input.activityId);
  }
  return registered;
});

function markLiveActivityRegistered(activityId: string): Effect.Effect<void> {
  return Effect.suspend(() => {
    unregisteredStartedLiveActivities.delete(activityId);
    liveActivityEndsLeftToLockHolder.delete(activityId);
    const waiter = liveActivityRegistrationWaiters.get(activityId);
    return waiter ? Effect.asVoid(Deferred.succeed(waiter, undefined)) : Effect.void;
  });
}

function forgetGoneLiveActivities(active: ReadonlyArray<LiveActivity<AgentActivityProps>>): void {
  const activeIds = new Set(active.map((activity) => activity.getId()));
  for (const activityId of unregisteredStartedLiveActivities.keys()) {
    if (!activeIds.has(activityId)) {
      unregisteredStartedLiveActivities.delete(activityId);
    }
  }
}

function scheduleActiveLiveActivityRegistrationRetry(): void {
  if (
    activeLiveActivityRegistrationRetry ||
    !relayTokenProvider ||
    AppState.currentState === "background"
  ) {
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
)(function* (): Effect.fn.Return<void, never, AgentAwarenessRegistrationServices> {
  if (!canRegisterRemoteLiveActivities() || !relayTokenProvider) {
    return;
  }

  // The home-screen widget has no push path of its own, so every foreground
  // refresh repaints it from one snapshot read. Yields undefined once the
  // account changed or a newer read started, so a stale result is never
  // shown or primed.
  const generation = deviceRegistrationGeneration;
  const isCurrentAccount = () =>
    relayTokenProvider !== null && deviceRegistrationGeneration === generation;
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
    try: () => {
      const active = getAgentLiveActivities();
      forgetGoneLiveActivities(active);
      return active;
    },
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

  // The relay tracks exactly one card per device; if concurrent arming ever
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

  // Activities are only ever created here, in the foreground, where the
  // update token can be observed and registered immediately — the relay never
  // remote-starts one (background push-to-start wakes proved too unreliable
  // to hand the token over).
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
    const m = yield* Effect.promise(() => getMessages());
    // A sign-out, account switch, or newer read during the preference read
    // makes this snapshot stale; priming now could bring old rows back.
    if (!isNewestRead()) {
      return;
    }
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
            startTrackedAgentLiveActivity(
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

  // An existing card keeps its push token registered without waiting on the
  // relay; the widget still repaints afterwards.
  if (hadActivities) {
    yield* refreshWidget;
  }
});
