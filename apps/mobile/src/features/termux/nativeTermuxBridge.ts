import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

const NATIVE_TERMUX_BRIDGE_MODULE_NAME = "T3TermuxBridge";

export interface TermuxBridgeStatus {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly hasRunCommandPermission: boolean;
  readonly termuxVersionName: string | null;
}

export interface TermuxPermissionRequestResult {
  readonly granted: boolean;
  readonly status: string;
  readonly canAskAgain: boolean;
}

export interface TermuxRunCommandOptions {
  readonly commandPath: string;
  readonly arguments?: ReadonlyArray<string>;
  readonly workdir?: string;
  readonly background?: boolean;
  readonly waitForResult?: boolean;
  readonly timeoutMs?: number;
}

export interface TermuxRunCommandResult {
  readonly dispatched: boolean;
  readonly timedOut: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errCode: number | null;
  readonly errMsg: string | null;
}

interface NativeTermuxBridgeModule {
  readonly bridgeRevision?: number;
  readonly getStatus: () => TermuxBridgeStatus;
  readonly requestRunCommandPermission: () => Promise<TermuxPermissionRequestResult>;
  readonly runCommand: (
    commandPath: string,
    argumentsList: ReadonlyArray<string>,
    workdir: string | null,
    background: boolean,
    waitForResult: boolean,
    timeoutMs: number,
  ) => Promise<TermuxRunCommandResult>;
  readonly armServerLifecycle?: (
    commandPath: string,
    argumentsList: ReadonlyArray<string>,
    workdir: string | null,
  ) => boolean;
  readonly disarmServerLifecycle?: () => void;
  readonly openTermuxApp: () => boolean;
  readonly openAppSettings: () => boolean;
}

const UNSUPPORTED_STATUS: TermuxBridgeStatus = Object.freeze({
  supported: false,
  installed: false,
  hasRunCommandPermission: false,
  termuxVersionName: null,
});

function resolveNativeTermuxBridge(): NativeTermuxBridgeModule | null {
  if (Platform.OS !== "android") {
    return null;
  }
  try {
    if (typeof requireOptionalNativeModule !== "function") {
      return null;
    }
    return requireOptionalNativeModule<NativeTermuxBridgeModule>(NATIVE_TERMUX_BRIDGE_MODULE_NAME);
  } catch {
    return null;
  }
}

export function isTermuxBridgeAvailable(): boolean {
  return resolveNativeTermuxBridge() !== null;
}

export function getTermuxBridgeStatus(): TermuxBridgeStatus {
  const native = resolveNativeTermuxBridge();
  if (native === null) {
    return UNSUPPORTED_STATUS;
  }
  try {
    return native.getStatus();
  } catch {
    return UNSUPPORTED_STATUS;
  }
}

export async function requestTermuxRunCommandPermission(): Promise<TermuxPermissionRequestResult> {
  const native = resolveNativeTermuxBridge();
  if (native === null) {
    return { granted: false, status: "unsupported", canAskAgain: false };
  }
  return native.requestRunCommandPermission();
}

export async function runTermuxCommand(
  options: TermuxRunCommandOptions,
): Promise<TermuxRunCommandResult> {
  const native = resolveNativeTermuxBridge();
  if (native === null) {
    throw new Error("T3TermuxBridge native module is unavailable on this build.");
  }
  return native.runCommand(
    options.commandPath,
    options.arguments ? [...options.arguments] : [],
    options.workdir ?? null,
    options.background ?? true,
    options.waitForResult ?? false,
    options.timeoutMs ?? 10_000,
  );
}

export function openTermuxApp(): boolean {
  const native = resolveNativeTermuxBridge();
  if (native === null) return false;
  try {
    return native.openTermuxApp();
  } catch {
    return false;
  }
}

export function openAppPermissionSettings(): boolean {
  const native = resolveNativeTermuxBridge();
  if (native === null) return false;
  try {
    return native.openAppSettings();
  } catch {
    return false;
  }
}

export function armTermuxServerLifecycle(stopCommand: TermuxRunCommandOptions): boolean {
  const native = resolveNativeTermuxBridge();
  if (native === null || typeof native.armServerLifecycle !== "function") {
    return false;
  }
  try {
    return native.armServerLifecycle(
      stopCommand.commandPath,
      stopCommand.arguments ? [...stopCommand.arguments] : [],
      stopCommand.workdir ?? null,
    );
  } catch {
    return false;
  }
}

export function disarmTermuxServerLifecycle(): void {
  const native = resolveNativeTermuxBridge();
  if (native === null || typeof native.disarmServerLifecycle !== "function") {
    return;
  }
  try {
    native.disarmServerLifecycle();
  } catch {
    // Ignore errors when stopping an already-inactive service.
  }
}
