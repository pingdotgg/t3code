import { AuthAdministrativeClientScopes } from "@t3tools/contracts";
import { requireOptionalNativeModule, type NativeModule } from "expo";
import { msg } from "gt-react-native";
import { useCallback, useEffect, useState } from "react";
import { AppState, Platform, type Permission } from "react-native";

import { m } from "../../i18n/forkMessages";

/** Not Termux setup's old 3773, which may still be serving on phones that used it. */
export const DEVICE_SERVER_PORT = 3774;

export interface DeviceRuntimeJob {
  readonly kind: "install" | "update" | "provider";
  readonly running: boolean;
  readonly step: string | null;
  readonly stepTitle: string | null;
  readonly stepNumber: number;
  readonly stepCount: number;
  readonly error: string | null;
}

export type LoginProvider = "claudeAgent" | "muse";

export type DeviceRuntimeLogin = { readonly provider: LoginProvider } & (
  | { readonly state: "starting" }
  /** The browser is open; manualUrl ends on a code to paste, if the browser can't return. */
  | { readonly state: "browser"; readonly manualUrl: string | null }
  | { readonly state: "deviceCode"; readonly url: string; readonly code: string }
  | { readonly state: "done" }
  | { readonly state: "cancelled" }
  | { readonly state: "failed"; readonly message: string }
);

export interface DeviceRuntimeStatus {
  /** A 64-bit ARM phone, or an x86_64 emulator, with proot in the APK. */
  readonly supported: boolean;
  /** All files access, which phone storage at /sdcard needs. */
  readonly storageAccess: boolean;
  readonly installed: boolean;
  readonly serverRunning: boolean;
  readonly job: DeviceRuntimeJob | null;
  readonly login: DeviceRuntimeLogin | null;
}

/** What is installed in the runtime's Ubuntu. */
export interface DeviceRuntimeInspection {
  readonly nodeVersion: string | null;
  readonly claudeVersion: string | null;
  readonly claudeSignedIn: boolean | null;
  readonly codexInstalled: boolean;
  readonly museVersion: string | null;
  readonly museSavedLogin: boolean;
  readonly claudePlan: string | null;
  readonly t3Version: string | null;
  readonly previousVersion: string | null;
}

export type AgentAccessPolicy = "ask" | "allow" | "deny";

/** A kind of phone data or action agents reach through termux-* commands. */
export interface AgentAccessCategory {
  readonly id: string;
  readonly policy: AgentAccessPolicy;
  /** Android has granted the permission (or notification access) it needs. */
  readonly granted: boolean;
  /** Android permissions to request; empty for notification access. */
  readonly permissions: ReadonlyArray<Permission>;
}

type DeviceRuntimeEvents = {
  onJob(job: DeviceRuntimeJob): void;
  onLogin(login: DeviceRuntimeLogin): void;
};

declare class T3DeviceRuntimeModule extends NativeModule<DeviceRuntimeEvents> {
  /** Translations keyed by the English Kotlin shows, with `{name}` placeholders kept. */
  setText(translations: Readonly<Record<string, string>>): void;
  getStatus(): DeviceRuntimeStatus;
  install(): Promise<void>;
  openStorageSettings(): void;
  getAgentAccess(): ReadonlyArray<AgentAccessCategory>;
  setAgentAccess(id: string, policy: AgentAccessPolicy): void;
  openNotificationAccessSettings(): void;
  openDeveloperSettings(): void;
  update(): Promise<void>;
  installProvider(id: "claude-code" | "codex" | "muse" | "upgrade-claude-code"): Promise<void>;
  checkStorage(): Promise<void>;
  confirmServer(version: string): Promise<void>;
  restoreServer(): Promise<void>;
  serverActive(): boolean;
  cancelJob(): void;
  getJobLog(): ReadonlyArray<string>;
  inspect(serverOnly: boolean): Promise<Readonly<Record<string, string>>>;
  startServer(port: number): void;
  stopServer(): Promise<void>;
  serverLog(lines: number): string;
  pair(scopes: ReadonlyArray<string>): Promise<string>;
  startLogin(provider: LoginProvider): void;
  submitLoginCode(code: string): void;
  cancelLogin(): void;
  logout(provider: LoginProvider): Promise<number>;
  remove(): Promise<void>;
}

export const deviceRuntime =
  Platform.OS === "android"
    ? requireOptionalNativeModule<T3DeviceRuntimeModule>("T3DeviceRuntime")
    : null;

export function supportsDeviceRuntime(): boolean {
  return deviceRuntime?.getStatus().supported === true;
}

export function requireDeviceRuntime(): T3DeviceRuntimeModule {
  if (deviceRuntime === null) throw new Error("The on-device runtime needs the Android app.");
  return deviceRuntime;
}

function nonEmpty(value: string | undefined): string | null {
  return value === undefined || value.length === 0 ? null : value;
}

export function parseDeviceInspection(
  values: Readonly<Record<string, string>>,
): DeviceRuntimeInspection {
  return {
    nodeVersion: nonEmpty(values.node_version),
    claudeVersion: nonEmpty(values.claude_version),
    claudeSignedIn:
      values.claude_signed_in === "true"
        ? true
        : values.claude_signed_in === "false"
          ? false
          : null,
    codexInstalled: values.codex_installed === "true",
    museVersion: nonEmpty(values.muse_version),
    museSavedLogin: values.muse_saved_login === "true",
    claudePlan: nonEmpty(values.claude_plan),
    t3Version: nonEmpty(values.t3_version),
    previousVersion: nonEmpty(values.previous_version),
  };
}

export async function inspectDeviceRuntime(): Promise<DeviceRuntimeInspection> {
  return parseDeviceInspection(await requireDeviceRuntime().inspect(false));
}

/** The runtime's state, kept current by its job and sign-in events. */
export function useDeviceRuntimeStatus() {
  const native = requireDeviceRuntime();
  const [status, setStatus] = useState<DeviceRuntimeStatus>(() => native.getStatus());
  const refresh = useCallback(() => setStatus(native.getStatus()), [native]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the native installer and sign-in, and storage grants made in system settings
  useEffect(() => {
    const job = native.addListener("onJob", () => setStatus(native.getStatus()));
    const login = native.addListener("onLogin", () => setStatus(native.getStatus()));
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") setStatus(native.getStatus());
    });
    return () => {
      job.remove();
      login.remove();
      app.remove();
    };
  }, [native]);
  return { status, refresh };
}

/** The phone's T3 server, as phone-server.ts starts, pairs, updates and stops it. */
export const deviceServer = {
  /** Why the server can't start right now, or null when it can. */
  unavailable(): string | null {
    const status = deviceRuntime?.getStatus();
    if (!status?.installed) return m(msg("T3 Code isn't installed on this phone anymore."));
    if (status.job?.running) return m(msg("Setup or an update is still running."));
    return null;
  },
  /** Starts the server in the background; callers wait for its port to answer. */
  launch(port: number) {
    requireDeviceRuntime().startServer(port);
  },
  stop: () => requireDeviceRuntime().stopServer(),
  /** Mints a pairing token inside Ubuntu. Linking the phone to T3 Connect needs the admin scopes. */
  pairingUrl: () => requireDeviceRuntime().pair(AuthAdministrativeClientScopes),
  active: () => requireDeviceRuntime().serverActive(),
  installedVersion: async () => (await requireDeviceRuntime().inspect(true)).t3_version,
  update: () => requireDeviceRuntime().update(),
  restore: () => requireDeviceRuntime().restoreServer(),
  // Cleanup can wait for the next connection. The server already answered successfully.
  async confirm(version: string | null) {
    if (version) await deviceRuntime?.confirmServer(version).catch(() => undefined);
  },
  logTail: () => requireDeviceRuntime().serverLog(15),
};
