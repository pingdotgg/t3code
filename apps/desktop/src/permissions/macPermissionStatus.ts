// oxlint-disable-next-line effecttsgo/node-builtin-import -- Probes TCC from a child process that macOS attributes to T3 Code.
import * as NodeChildProcess from "node:child_process";

import type { DesktopMacPermissionStates, MacPermissionState } from "@t3tools/contracts/ipc";
import * as Electron from "electron";

import type { MacPermission } from "./MacPermission.ts";

type ComputerMacPermission = Exclude<MacPermission, "full-disk-access">;

/** TCC status for the panes a renderer can check; Full Disk Access has no API and is probed by callers. */
export function isMacPermissionGranted(permission: ComputerMacPermission) {
  return permission === "accessibility"
    ? Electron.systemPreferences.isTrustedAccessibilityClient(false)
    : Electron.systemPreferences.getMediaAccessStatus("screen") === "granted";
}

const FRESH_PROBE_TIMEOUT_MS = 5_000;
const FRESH_PROBE_SCRIPT = [
  'ObjC.import("ApplicationServices");',
  'ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);',
  "JSON.stringify({ accessibility: $.AXIsProcessTrusted(), screenRecording: $.CGPreflightScreenCaptureAccess() });",
].join(" ");

/**
 * macOS answers a running process from its cached TCC decision, so a grant made
 * while T3 Code runs stays denied here. A new child process asks afresh and is
 * attributed to T3 Code, so it sees what System Settings shows.
 */
function probeFreshMacPermissions(): Promise<Record<
  "accessibility" | "screenRecording",
  boolean
> | null> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", FRESH_PROBE_SCRIPT],
      { timeout: FRESH_PROBE_TIMEOUT_MS },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          const parsed: unknown = JSON.parse(stdout);
          resolve(
            typeof parsed === "object" && parsed !== null
              ? {
                  accessibility: Reflect.get(parsed, "accessibility") === true,
                  screenRecording: Reflect.get(parsed, "screenRecording") === true,
                }
              : null,
          );
        } catch {
          resolve(null);
        }
      },
    );
  });
}

// A grant this process cannot see stays unseen until restart, so stop probing for it.
const restartPending = { accessibility: false, screenRecording: false };

export async function readMacPermissionStates(): Promise<DesktopMacPermissionStates> {
  const current = {
    accessibility: isMacPermissionGranted("accessibility"),
    screenRecording: isMacPermissionGranted("screen-recording"),
  };
  const needsProbe =
    (!current.accessibility && !restartPending.accessibility) ||
    (!current.screenRecording && !restartPending.screenRecording);
  const fresh = needsProbe ? await probeFreshMacPermissions() : null;
  const state = (key: keyof typeof current): MacPermissionState => {
    if (current[key]) return "granted";
    if (fresh?.[key]) restartPending[key] = true;
    return restartPending[key] ? "restart-required" : "denied";
  };
  return { accessibility: state("accessibility"), screenRecording: state("screenRecording") };
}

/** True once System Settings allows it, even when this process needs a restart to see it. */
export async function isMacPermissionAllowed(permission: ComputerMacPermission) {
  const states = await readMacPermissionStates();
  return states[permission === "accessibility" ? "accessibility" : "screenRecording"] !== "denied";
}

/**
 * Triggers the system prompt that adds T3 Code to the pane's list. Accessibility
 * prompts through the trust check; Screen Recording prompts on first capture.
 */
export async function requestMacPermission(permission: ComputerMacPermission) {
  if (permission === "accessibility") {
    Electron.systemPreferences.isTrustedAccessibilityClient(true);
    return;
  }
  if (Electron.systemPreferences.getMediaAccessStatus("screen") !== "not-determined") return;
  try {
    await Electron.desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 1, height: 1 },
    });
  } catch {
    // A denied probe leaves the status for the caller to read.
  }
}
