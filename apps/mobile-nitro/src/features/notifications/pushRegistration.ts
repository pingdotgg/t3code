import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayAgentActivitySnapshotResponse,
  RelayDeviceRegistrationRequest,
  RelayLiveActivityRegistrationRequest,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { loadDeviceId, loadOrCreateDeviceId } from "../../connection/backgroundActivity.ts";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m } from "../../i18n/messages.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { markStartupPhase } from "../../platform/startupTrace.ts";
import { loadPreferences, readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import {
  AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
  agentActivityText,
  publishAgentActivityWidget,
} from "../../widgets/agentActivityWidget.ts";

export interface PushRegistrationState {
  readonly status: "unknown" | "pending" | "registered" | "failed";
  /** The relay holds this device's APNs / FCM token, so it can deliver notifications. */
  readonly withPushToken: boolean;
}

export const pushRegistrationAtom = Atom.make<PushRegistrationState>({
  status: "unknown",
  withPushToken: false,
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:push-registration"));

export interface PushRegistrationSession {
  readonly accountId: string;
  readonly readClerkToken: () => Promise<string | null>;
}

const PUSH_TOKEN_WAIT_MS = 15_000;
const ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS = 60_000;
const INITIAL_RECONCILE_DELAY_MS = 600;
const LIVE_ACTIVITY_RETRY_DELAY_MS = 15_000;
const BACKGROUND_ACTIVITY_REGISTRATION_TIMEOUT_MS = 3_000;

const registerDevice = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:push:register-device",
  execute: (input: {
    readonly clerkToken: string;
    readonly payload: RelayDeviceRegistrationRequest;
  }) =>
    ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.registerDevice(input))),
});

const unregisterDevice = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:push:unregister-device",
  execute: (input: { readonly clerkToken: string; readonly deviceId: string }) =>
    ManagedRelay.ManagedRelayClient.pipe(
      Effect.flatMap((client) => client.unregisterDevice(input)),
    ),
});

const registerLiveActivity = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:push:register-live-activity",
  execute: (input: {
    readonly clerkToken: string;
    readonly payload: RelayLiveActivityRegistrationRequest;
  }) =>
    ManagedRelay.ManagedRelayClient.pipe(
      Effect.flatMap((client) => client.registerLiveActivity(input)),
      Effect.as("registered" as const),
      Effect.catchIf(ManagedRelay.isDeviceNotRegisteredError, () =>
        Effect.succeed("missing-device" as const),
      ),
    ),
});

const readAgentActivitySnapshotCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:push:agent-activity-snapshot",
  execute: (input: { readonly clerkToken: string }) =>
    ManagedRelay.ManagedRelayClient.pipe(
      Effect.flatMap((client) => client.getAgentActivitySnapshot(input)),
    ),
});

let session: PushRegistrationSession | null = null;
let generation = 0;
let acceptedSignature: string | null = null;
let lastPushToken: string | null = null;
let running: Promise<boolean> | null = null;
let rerun = false;
let registrationQueue: Promise<unknown> = Promise.resolve();
let liveActivitiesOverride: boolean | undefined;
let stopForegroundListener: (() => void) | null = null;
let initialReconcileTimer: ReturnType<typeof setTimeout> | null = null;
let liveActivityRetryTimer: ReturnType<typeof setTimeout> | null = null;
let widgetSnapshotReads = 0;
let liveActivityTokenListenerInstalled = false;
let startingLiveActivity: Promise<string | undefined> | null = null;
const registeredActivityPushTokens = new Map<string, number>();
const registeredActivityIds = new Set<string>();
const unregisteredStartedActivityIds = new Set<string>();
const endedUnregisteredActivityIds = new Set<string>();
const inFlightActivityRegistrations = new Map<string, Promise<boolean>>();
const pendingBackgroundCleanupIds = new Set<string>();
const liveActivityRegistrationWaiters = new Map<string, Set<() => void>>();

function setState(next: PushRegistrationState): void {
  const current = appAtomRegistry.get(pushRegistrationAtom);
  if (current.status === next.status && current.withPushToken === next.withPushToken) return;
  appAtomRegistry.set(pushRegistrationAtom, next);
}

function readPushToken(): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(lastPushToken), PUSH_TOKEN_WAIT_MS);
    t3Platform()
      .registerForPushNotifications()
      .then(
        (token) => {
          lastPushToken = token;
          resolve(token);
        },
        // A failed lookup must not drop a token the relay already holds.
        () => resolve(lastPushToken),
      )
      .finally(() => clearTimeout(timer));
  });
}

function isLiveActivitiesEnabled(): boolean {
  return liveActivitiesOverride ?? readPreferences().liveActivitiesEnabled !== false;
}

function appUrlScheme(bundleId: string): string {
  return bundleId.endsWith(".dev") ? "t3nitro-dev" : "t3nitro";
}

/** Resolves false only when the relay rejected this registration. */
async function registerOnce(overrideLiveActivities?: boolean): Promise<boolean> {
  const current = session;
  const expected = generation;
  if (current === null) return true;
  // Sign-in can start this before App reads the saved preferences.
  await loadPreferences();
  if (expected !== generation) return true;
  const liveActivitiesEnabled = overrideLiveActivities ?? isLiveActivitiesEnabled();
  const build = t3Platform().getAppBuild();
  const isAndroid = build.apsEnvironment === "";
  const deviceId = loadOrCreateDeviceId();

  if (isAndroid) {
    try {
      t3Platform().configureAndroidAgentNotifications(
        deviceId,
        current.accountId,
        appUrlScheme(build.bundleId),
        liveActivitiesEnabled,
      );
    } catch {
      // Non-fatal in headless test environments.
    }
  }

  const permission = await t3Platform().getNotificationPermission();
  // Android FCM data delivery is independent of notification permission; iOS requires permission.
  const pushToken = permission === "granted" || isAndroid ? await readPushToken() : null;
  // Read after the waits above so a switch flipped meanwhile is what gets sent.
  const alertKinds = resolveThreadAlertKinds(readPreferences().notificationsOnlyWhenNeeded);
  const parsedMajor = Number.parseInt(build.systemVersion.split(".")[0] ?? "", 10);
  const payload: RelayDeviceRegistrationRequest = isAndroid
    ? {
        deviceId,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- stored by the relay as the device's name
        label: build.deviceName.trim() || "Android device",
        platform: "android",
        androidApiLevel: Number.isFinite(parsedMajor) ? Math.max(parsedMajor, 24) : 26,
        ...(build.version ? { appVersion: build.version } : {}),
        bundleId: build.bundleId,
        ...(pushToken ? { pushToken } : {}),
        preferences: {
          liveActivitiesEnabled: liveActivitiesEnabled && permission === "granted",
          notificationsEnabled: permission === "granted",
          ...alertKinds,
        },
      }
    : {
        deviceId,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- stored by the relay as the device's name
        label: build.deviceName.trim() || "iOS device",
        platform: "ios",
        iosMajorVersion: Number.isFinite(parsedMajor) ? Math.max(parsedMajor, 18) : 18,
        ...(build.version ? { appVersion: build.version } : {}),
        bundleId: build.bundleId,
        apsEnvironment: build.apsEnvironment === "sandbox" ? "sandbox" : "production",
        ...(pushToken ? { pushToken } : {}),
        preferences: {
          liveActivitiesEnabled,
          notificationsEnabled: permission === "granted",
          ...alertKinds,
        },
      };
  const signature = JSON.stringify(payload);
  if (expected !== generation) return true;
  if (signature === acceptedSignature) {
    setState({ status: "registered", withPushToken: Boolean(pushToken) });
    return true;
  }
  markStartupPhase("Push registration authorization started");
  const clerkToken = await current
    .readClerkToken()
    .finally(() => markStartupPhase("Push registration authorization finished"));
  if (expected !== generation) return true;
  if (!clerkToken) {
    setState({ status: "unknown", withPushToken: false });
    return true;
  }
  markStartupPhase("Push registration requested");
  // The relay can commit a send whose response is lost, so the old signature may no longer be
  // what it holds.
  acceptedSignature = null;
  const result = await runAtomCommand(appAtomRegistry, registerDevice, {
    clerkToken,
    payload,
  }).finally(() => markStartupPhase("Push registration finished"));
  if (expected !== generation) return true;
  if (result._tag === "Success") {
    acceptedSignature = signature;
    setState({ status: "registered", withPushToken: Boolean(pushToken) });
    return true;
  }
  if (appAtomRegistry.get(pushRegistrationAtom).status !== "registered") {
    setState({ status: "failed", withPushToken: false });
  }
  return false;
}

// Settings refreshes and the Live Activity switch both read preferences, then send. One at a time
// keeps an older read from reaching the relay after a newer one.
function registerInOrder(overrideLiveActivities?: boolean): Promise<boolean> {
  const next = registrationQueue.then(() => registerOnce(overrideLiveActivities));
  registrationQueue = next.catch(() => undefined);
  return next;
}

async function registerLiveActivityTokenWithRelay(activityPushToken: string): Promise<boolean> {
  const current = session;
  if (current === null || !activityPushToken) return false;
  const acceptedAt = registeredActivityPushTokens.get(activityPushToken);
  if (acceptedAt !== undefined && Date.now() - acceptedAt < ACTIVITY_TOKEN_REREGISTER_INTERVAL_MS) {
    return true;
  }
  const expected = generation;
  const payload = { deviceId: loadOrCreateDeviceId(), activityPushToken };
  const register = async () => {
    const clerkToken = await current.readClerkToken().catch(() => null);
    if (!clerkToken || expected !== generation) return;
    const result = await runAtomCommand(appAtomRegistry, registerLiveActivity, {
      clerkToken,
      payload,
    });
    if (expected === generation && result._tag === "Success") return result.value;
  };
  let status = await register();
  if (status === "missing-device" && expected === generation) {
    // The card can arrive before the first device registration, or after the relay pruned it.
    acceptedSignature = null;
    await refreshPushRegistration();
    if (expected !== generation || acceptedSignature === null) return false;
    status = await register();
  }
  if (status !== "registered" || expected !== generation) return false;
  registeredActivityPushTokens.set(activityPushToken, Date.now());
  return true;
}

function notifyActivityRegistered(activityId: string): void {
  registeredActivityIds.add(activityId);
  unregisteredStartedActivityIds.delete(activityId);
  pendingBackgroundCleanupIds.delete(activityId);
  const waiters = liveActivityRegistrationWaiters.get(activityId);
  if (!waiters) return;
  liveActivityRegistrationWaiters.delete(activityId);
  for (const wake of waiters) wake();
}

async function startTrackedAgentLiveActivity(
  propsJson: string,
  staleDateMs: number,
): Promise<string | undefined> {
  if (startingLiveActivity !== null) return undefined;
  const platform = t3Platform();
  try {
    if (platform.getActiveAgentLiveActivityIds().length > 0) return undefined;
  } catch {
    return undefined;
  }
  const expected = generation;
  const start = platform
    .startAgentLiveActivity(propsJson, staleDateMs)
    .then(async (activityId) => {
      if (!activityId) return activityId;
      if (expected !== generation || !isLiveActivitiesEnabled()) {
        endedUnregisteredActivityIds.add(activityId);
        let canEndAll = session === null;
        if (!canEndAll) {
          try {
            const activeIds = platform.getActiveAgentLiveActivityIds();
            canEndAll = activeIds.length === 1 && activeIds[0] === activityId;
          } catch {
            canEndAll = false;
          }
        }
        if (canEndAll) {
          await platform.endAllAgentLiveActivities().catch(() => undefined);
        }
        return undefined;
      }
      if (!registeredActivityIds.has(activityId)) {
        unregisteredStartedActivityIds.add(activityId);
        if (currentAppState() === "background") {
          void cleanupUnregisteredLiveActivitiesInBackground().catch(() => undefined);
        }
      }
      return activityId;
    })
    .catch(() => undefined);
  startingLiveActivity = start;
  try {
    return await start;
  } finally {
    if (startingLiveActivity === start) startingLiveActivity = null;
  }
}

async function endUnregisteredLiveActivitiesInBackground(expected: number): Promise<void> {
  if (Platform.OS !== "ios" || expected !== generation || currentAppState() !== "background") {
    return;
  }
  const platform = t3Platform();
  let activeIds: string[] = [];
  try {
    activeIds = platform.getActiveAgentLiveActivityIds();
  } catch {
    return;
  }
  const unregistered = activeIds.filter((activityId) =>
    unregisteredStartedActivityIds.has(activityId),
  );
  // Only end when every active card is an unregistered one started in this process, so pre-existing
  // cards from before an app restart or accepted cards are never removed.
  if (unregistered.length === 0 || unregistered.length !== activeIds.length) return;
  const stillInFlight = unregistered.filter((activityId) =>
    inFlightActivityRegistrations.has(activityId),
  );
  if (stillInFlight.length > 0) {
    // The relay keeps one token per device, so keep the card while its registration is in flight.
    for (const activityId of stillInFlight) pendingBackgroundCleanupIds.add(activityId);
    return;
  }
  for (const activityId of unregistered) {
    unregisteredStartedActivityIds.delete(activityId);
    pendingBackgroundCleanupIds.delete(activityId);
    endedUnregisteredActivityIds.add(activityId);
  }
  await platform.endAllAgentLiveActivities().catch(() => undefined);
}

function registerLiveActivityForActivity(
  activityId: string,
  activityPushToken: string,
): Promise<boolean> {
  if (!activityPushToken || endedUnregisteredActivityIds.has(activityId)) {
    return Promise.resolve(false);
  }
  const expected = generation;
  const previous = inFlightActivityRegistrations.get(activityId);
  const run = (async (): Promise<boolean> => {
    if (previous) await previous.catch(() => undefined);
    if (expected !== generation || endedUnregisteredActivityIds.has(activityId)) return false;
    const ok = await registerLiveActivityTokenWithRelay(activityPushToken).catch(() => false);
    if (expected !== generation) return false;
    if (ok) {
      notifyActivityRegistered(activityId);
      return true;
    }
    return false;
  })();
  inFlightActivityRegistrations.set(activityId, run);
  return run.finally(() => {
    if (inFlightActivityRegistrations.get(activityId) === run) {
      inFlightActivityRegistrations.delete(activityId);
    }
    if (pendingBackgroundCleanupIds.delete(activityId) && !registeredActivityIds.has(activityId)) {
      void endUnregisteredLiveActivitiesInBackground(expected).catch(() => undefined);
    }
  });
}

async function cleanupUnregisteredLiveActivitiesInBackground(): Promise<void> {
  if (Platform.OS !== "ios" || session === null) return;
  const expected = generation;
  const platform = t3Platform();
  let activeIds: string[] = [];
  try {
    activeIds = platform.getActiveAgentLiveActivityIds();
  } catch {
    return;
  }
  const unregistered = activeIds.filter((activityId) =>
    unregisteredStartedActivityIds.has(activityId),
  );
  if (unregistered.length === 0) return;

  for (const activityId of unregistered) {
    if (inFlightActivityRegistrations.has(activityId)) continue;
    const token = platform.getAgentLiveActivityPushToken(activityId);
    if (token) {
      void registerLiveActivityForActivity(activityId, token).catch(() => undefined);
    }
  }

  await new Promise<void>((resolve) => {
    const remaining = () =>
      unregistered.filter((activityId) => unregisteredStartedActivityIds.has(activityId));
    if (expected !== generation || remaining().length === 0) {
      resolve();
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      if (expected === generation && remaining().length > 0 && timer !== undefined) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const activityId of unregistered) {
        const set = liveActivityRegistrationWaiters.get(activityId);
        set?.delete(finish);
        if (set?.size === 0) liveActivityRegistrationWaiters.delete(activityId);
      }
      resolve();
    };
    const onTimeout = () => {
      timer = undefined;
      finish();
    };
    for (const activityId of unregistered) {
      let set = liveActivityRegistrationWaiters.get(activityId);
      if (!set) {
        set = new Set();
        liveActivityRegistrationWaiters.set(activityId, set);
      }
      set.add(finish);
    }
    timer = setTimeout(onTimeout, BACKGROUND_ACTIVITY_REGISTRATION_TIMEOUT_MS);
  });

  await endUnregisteredLiveActivitiesInBackground(expected);
}

function ensureLiveActivityTokenListener(): void {
  if (liveActivityTokenListenerInstalled || Platform.OS !== "ios") return;
  liveActivityTokenListenerInstalled = true;
  try {
    t3Platform().setLiveActivityPushTokenListener((activityId, pushToken) => {
      if (pushToken && !endedUnregisteredActivityIds.has(activityId)) {
        void registerLiveActivityForActivity(activityId, pushToken).catch(() => undefined);
      }
    });
  } catch {
    liveActivityTokenListenerInstalled = false;
  }
}

async function fetchAgentActivitySnapshot(
  current: PushRegistrationSession,
): Promise<RelayAgentActivitySnapshotResponse | null> {
  const clerkToken = await current.readClerkToken().catch(() => null);
  if (!clerkToken) return null;
  const result = await runAtomCommand(appAtomRegistry, readAgentActivitySnapshotCommand, {
    clerkToken,
  });
  return result._tag === "Success" ? result.value : null;
}

function scheduleLiveActivityRetry(): void {
  if (liveActivityRetryTimer !== null || session === null) return;
  liveActivityRetryTimer = setTimeout(() => {
    liveActivityRetryTimer = null;
    void reconcileAgentActivityAndLiveActivities().catch(() => undefined);
  }, LIVE_ACTIVITY_RETRY_DELAY_MS);
}

/**
 * Reconciles active iOS Live Activities and repaints the Agent Activity Home Screen widget
 * (on both iOS and Android). Always deferred off the cold-start critical path.
 */
async function reconcileAgentActivityAndLiveActivities(): Promise<void> {
  const current = session;
  const expected = generation;
  if (current === null) return;
  const isCurrent = () => session === current && generation === expected;

  const refreshWidget = async () => {
    if (!isCurrent()) return undefined;
    const read = ++widgetSnapshotReads;
    const snapshot = await fetchAgentActivitySnapshot(current);
    if (!isCurrent() || read !== widgetSnapshotReads) return undefined;
    if (snapshot) {
      publishAgentActivityWidget({ kind: "snapshot", aggregate: snapshot.aggregate });
    } else {
      publishAgentActivityWidget({ kind: "unavailable" });
    }
    return snapshot;
  };

  if (Platform.OS !== "ios") {
    await refreshWidget();
    return;
  }

  const platform = t3Platform();
  try {
    platform.dismissEndedAgentLiveActivities();
  } catch {}

  let activeIds: string[] = [];
  try {
    activeIds = platform.getActiveAgentLiveActivityIds();
  } catch {
    activeIds = [];
  }

  const hadActivities = activeIds.length > 0;
  if (!hadActivities) {
    const snapshot = await refreshWidget();
    if (!isCurrent()) return;
    if (isLiveActivitiesEnabled() && snapshot?.aggregate && snapshot.aggregate.activeCount > 0) {
      let currentIds: string[] = [];
      try {
        currentIds = platform.getActiveAgentLiveActivityIds();
      } catch {}
      if (currentIds.length > 0) {
        activeIds = currentIds;
      } else {
        const { aggregate } = snapshot;
        const props = {
          text: agentActivityText(Math.max(aggregate.activeCount, aggregate.activities.length), m),
          title: aggregate.title,
          subtitle: aggregate.subtitle,
          activeCount: aggregate.activeCount,
          updatedAt: aggregate.updatedAt,
          activities: aggregate.activities,
        };
        const startedId = await startTrackedAgentLiveActivity(
          JSON.stringify(props),
          Date.now() + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
        );
        if (startedId) activeIds = [startedId];
      }
    }
  }

  let needsRetry = false;
  for (const activityId of activeIds) {
    const token = platform.getAgentLiveActivityPushToken(activityId);
    if (!token) {
      needsRetry = true;
      continue;
    }
    const ok = await registerLiveActivityForActivity(activityId, token).catch(() => false);
    if (!ok) needsRetry = true;
  }
  if (needsRetry && isCurrent()) scheduleLiveActivityRetry();

  if (hadActivities && isCurrent()) {
    await refreshWidget();
  }
}

/**
 * Arms a Live Activity on iOS when the user starts local agent work, matching apps/mobile's
 * `armAgentAwarenessLiveActivityForLocalWork`. Never blocks send.
 */
export function armLiveActivityForLocalWork(input: {
  readonly environmentId: EnvironmentId;
  readonly threadTitle: string;
  readonly projectTitle: string;
}): void {
  if (Platform.OS !== "ios" || session === null || !isLiveActivitiesEnabled()) return;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId));
  if (config?.environment.capabilities.agentActivityPublishing === false) return;

  void (async () => {
    try {
      const platform = t3Platform();
      if (platform.getActiveAgentLiveActivityIds().length > 0) return;
      const nowIso = new Date().toISOString();
      const props = {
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
            phase: "starting" as const,
            status: m(msg({ context: "agent status" })`Connecting`),
            updatedAt: nowIso,
            deepLink: "/",
          },
        ],
      };
      const activityId = await startTrackedAgentLiveActivity(
        JSON.stringify(props),
        Date.now() + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
      );
      if (!activityId) return;
      const token = platform.getAgentLiveActivityPushToken(activityId);
      const registered = token
        ? await registerLiveActivityForActivity(activityId, token).catch(() => false)
        : false;
      if (!registered) scheduleLiveActivityRetry();
    } catch {
      // Non-fatal if Live Activities are disabled or unsupported.
    }
  })();
}

/**
 * Registers (again) now, or after the registration already running. Resolves false when the relay
 * rejected the last attempt.
 */
export function refreshPushRegistration(): Promise<boolean> {
  if (running !== null) {
    rerun = true;
    return running;
  }
  if (appAtomRegistry.get(pushRegistrationAtom).status !== "registered") {
    setState({ status: "pending", withPushToken: false });
  }
  running = (async () => {
    let accepted: boolean;
    do {
      rerun = false;
      accepted = await registerInOrder().catch(() => {
        if (appAtomRegistry.get(pushRegistrationAtom).status !== "registered") {
          setState({ status: "failed", withPushToken: false });
        }
        return false;
      });
    } while (rerun);
    running = null;
    return accepted;
  })();
  return running;
}

/** Updates this device's relay registration with the new Live Activity preference immediately. */
export async function updateLiveActivityRegistrationPreference(enabled: boolean): Promise<void> {
  liveActivitiesOverride = enabled;
  acceptedSignature = null;
  if (!enabled && Platform.OS === "ios") {
    try {
      await t3Platform().endAllAgentLiveActivities();
    } catch {}
  }
  if (session === null) return;
  await registerInOrder(enabled);
  if (enabled) {
    void reconcileAgentActivityAndLiveActivities().catch(() => undefined);
  }
}

/** Reads a fresh Clerk relay token from the active T3 Connect session, or null when signed out. */
export async function readPushSessionClerkToken(): Promise<string | null> {
  if (session === null) return null;
  return session.readClerkToken().catch(() => null);
}

/** Follows the T3 Connect session: registers on sign-in, stops on sign-out. */
export function setPushRegistrationSession(next: PushRegistrationSession | null): void {
  const sameAccount = next !== null && session !== null && next.accountId === session.accountId;
  session = next;
  if (sameAccount) {
    if (appAtomRegistry.get(pushRegistrationAtom).status !== "registered") {
      void refreshPushRegistration();
    }
    return;
  }
  generation++;
  acceptedSignature = null;
  registeredActivityPushTokens.clear();
  registeredActivityIds.clear();
  unregisteredStartedActivityIds.clear();
  endedUnregisteredActivityIds.clear();
  pendingBackgroundCleanupIds.clear();
  for (const waiters of liveActivityRegistrationWaiters.values()) {
    for (const wake of waiters) wake();
  }
  liveActivityRegistrationWaiters.clear();
  if (initialReconcileTimer !== null) {
    clearTimeout(initialReconcileTimer);
    initialReconcileTimer = null;
  }
  if (liveActivityRetryTimer !== null) {
    clearTimeout(liveActivityRetryTimer);
    liveActivityRetryTimer = null;
  }
  if (next === null) {
    stopForegroundListener?.();
    stopForegroundListener = null;
    if (Platform.OS === "android") {
      try {
        t3Platform().clearAndroidAgentNotifications();
      } catch {}
    } else if (Platform.OS === "ios") {
      void t3Platform()
        .endAllAgentLiveActivities()
        .catch(() => undefined);
    }
    publishAgentActivityWidget({ kind: "signed-out" });
    setState({ status: "unknown", withPushToken: false });
    return;
  }
  ensureLiveActivityTokenListener();
  publishAgentActivityWidget({ kind: "loading" });
  stopForegroundListener ??= onAppStateChange((state) => {
    if (state === "active") {
      void refreshPushRegistration();
      void reconcileAgentActivityAndLiveActivities().catch(() => undefined);
    } else if (state === "background") {
      void cleanupUnregisteredLiveActivitiesInBackground().catch(() => undefined);
    }
  });
  void refreshPushRegistration();
  // Defer initial Live Activity / widget snapshot reconciliation past cold launch.
  initialReconcileTimer = setTimeout(() => {
    initialReconcileTimer = null;
    void reconcileAgentActivityAndLiveActivities().catch(() => undefined);
  }, INITIAL_RECONCILE_DELAY_MS);
}

/** Removes this device from the account before sign-out, so its pushes stop. Best effort. */
export async function unregisterPushDevice(readClerkToken: () => Promise<string | null>) {
  const deviceId = loadDeviceId();
  if (!deviceId) return;
  const clerkToken = await readClerkToken().catch(() => null);
  if (!clerkToken) return;
  await runAtomCommand(appAtomRegistry, unregisterDevice, { clerkToken, deviceId });
}

export type NotificationPermission = "granted" | "denied" | "undetermined";

function toPermission(value: string): NotificationPermission {
  return value === "granted" || value === "denied" ? value : "undetermined";
}

export async function readNotificationPermission(): Promise<NotificationPermission> {
  return toPermission(await t3Platform().getNotificationPermission());
}

/** Asks for notification access when undetermined, and registers the token once granted. */
export async function requestNotificationPermission(): Promise<NotificationPermission> {
  const permission = toPermission(await t3Platform().requestNotificationPermission());
  if (permission === "granted") await refreshPushRegistration();
  return permission;
}
