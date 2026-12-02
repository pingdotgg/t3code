import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { RelayDeviceRegistrationRequest } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { loadDeviceId, loadOrCreateDeviceId } from "../../connection/backgroundActivity.ts";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { markStartupPhase } from "../../platform/startupTrace.ts";
import { appAtomRegistry } from "../../state/registry.ts";

// apps/mobile's agent-awareness/remoteRegistration.ts without Live Activities, widgets or
// Android: this device registers with the relay on sign-in and on each return to the foreground,
// with its APNs token once notifications are allowed.

export interface PushRegistrationState {
  readonly status: "unknown" | "pending" | "registered" | "failed";
  /** The relay holds this device's APNs token, so it can deliver notifications. */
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

// APNs answers registration with a token or an error, but offline it can stay silent.
const PUSH_TOKEN_WAIT_MS = 15_000;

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

let session: PushRegistrationSession | null = null;
let generation = 0;
let acceptedSignature: string | null = null;
let lastPushToken: string | null = null;
let running: Promise<void> | null = null;
let rerun = false;
let stopForegroundListener: (() => void) | null = null;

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

async function registerOnce(): Promise<void> {
  const current = session;
  const expected = generation;
  if (current === null) return;
  const permission = await t3Platform().getNotificationPermission();
  const pushToken = permission === "granted" ? await readPushToken() : null;
  const build = t3Platform().getAppBuild();
  const isAndroid = build.apsEnvironment === "";
  const parsedMajor = Number.parseInt(build.systemVersion.split(".")[0] ?? "", 10);
  const payload: RelayDeviceRegistrationRequest = isAndroid
    ? {
        deviceId: loadOrCreateDeviceId(),
        // oxlint-disable-next-line t3code/no-untranslated-copy -- stored by the relay as the device's name
        label: build.deviceName.trim() || "Android device",
        platform: "android",
        androidApiLevel: Number.isFinite(parsedMajor) ? Math.max(parsedMajor, 24) : 26,
        ...(build.version ? { appVersion: build.version } : {}),
        bundleId: build.bundleId,
        ...(pushToken ? { pushToken } : {}),
        preferences: {
          liveActivitiesEnabled: false,
          notificationsEnabled: permission === "granted",
          notifyOnApproval: true,
          notifyOnInput: true,
          notifyOnCompletion: true,
          notifyOnFailure: true,
        },
      }
    : {
        deviceId: loadOrCreateDeviceId(),
        // oxlint-disable-next-line t3code/no-untranslated-copy -- stored by the relay as the device's name
        label: build.deviceName.trim() || "iOS device",
        platform: "ios",
        // The relay's schema starts at 18 (apps/mobile's floor); it only gates Live Activities, which
        // this app never enables.
        iosMajorVersion: Number.isFinite(parsedMajor) ? Math.max(parsedMajor, 18) : 18,
        ...(build.version ? { appVersion: build.version } : {}),
        // The relay sends to this bundle id as the APNs topic, in this APNs environment.
        bundleId: build.bundleId,
        apsEnvironment: build.apsEnvironment === "sandbox" ? "sandbox" : "production",
        ...(pushToken ? { pushToken } : {}),
        preferences: {
          liveActivitiesEnabled: false,
          notificationsEnabled: permission === "granted",
          notifyOnApproval: true,
          notifyOnInput: true,
          notifyOnCompletion: true,
          notifyOnFailure: true,
        },
      };
  const signature = JSON.stringify(payload);
  if (signature === acceptedSignature) {
    setState({ status: "registered", withPushToken: Boolean(pushToken) });
    return;
  }
  markStartupPhase("Push registration authorization started");
  const clerkToken = await current
    .readClerkToken()
    .finally(() => markStartupPhase("Push registration authorization finished"));
  if (expected !== generation) return;
  if (!clerkToken) {
    setState({ status: "unknown", withPushToken: false });
    return;
  }
  markStartupPhase("Push registration requested");
  const result = await runAtomCommand(appAtomRegistry, registerDevice, {
    clerkToken,
    payload,
  }).finally(() => markStartupPhase("Push registration finished"));
  // A sign-out or account switch meanwhile owns the state.
  if (expected !== generation) return;
  if (result._tag === "Success") {
    acceptedSignature = signature;
    setState({ status: "registered", withPushToken: Boolean(pushToken) });
  } else if (appAtomRegistry.get(pushRegistrationAtom).status !== "registered") {
    // A failed refresh leaves the relay's accepted registration in place.
    setState({ status: "failed", withPushToken: false });
  }
}

/** Registers (again) now, or after the registration already running; resolves when done. */
export function refreshPushRegistration(): Promise<void> {
  if (running !== null) {
    rerun = true;
    return running;
  }
  if (appAtomRegistry.get(pushRegistrationAtom).status !== "registered") {
    setState({ status: "pending", withPushToken: false });
  }
  running = (async () => {
    do {
      rerun = false;
      await registerOnce().catch(() => {
        if (appAtomRegistry.get(pushRegistrationAtom).status !== "registered") {
          setState({ status: "failed", withPushToken: false });
        }
      });
    } while (rerun);
    running = null;
  })();
  return running;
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
  if (next === null) {
    stopForegroundListener?.();
    stopForegroundListener = null;
    setState({ status: "unknown", withPushToken: false });
    return;
  }
  stopForegroundListener ??= onAppStateChange((state) => {
    if (state === "active") void refreshPushRegistration();
  });
  void refreshPushRegistration();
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
