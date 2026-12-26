import type { DesktopSnapShotState } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

// Ports of apps/web's SnapShotSetupDialog.logic.ts and SnapShotSettings.logic.ts.

export const CaptureSetupStep = Schema.Literals(["access", "shortcut"]);
export type CaptureSetupStep = typeof CaptureSetupStep.Type;

export const CaptureSetupRequest = Schema.Literals(["access", "shortcut", "resume"]);
export type CaptureSetupRequest = typeof CaptureSetupRequest.Type;

export type CaptureSetupBackend =
  | "direct"
  | "niri"
  | "kde"
  | "hyprland"
  | "portal"
  | "picker"
  | "gnome";

export function captureSetupDesktopName(state: DesktopSnapShotState): string | undefined {
  if (state.mode !== "portal") return undefined;
  const desktop = state.linuxDesktop ?? captureSetupBackend(state);
  switch (desktop) {
    case "gnome":
      return "GNOME";
    case "kde":
      return "KDE Plasma";
    case "niri":
      return "Niri";
    case "hyprland":
      return "Hyprland";
    default:
      return undefined;
  }
}

export function captureSetupBackend(state: DesktopSnapShotState): CaptureSetupBackend {
  if (state.mode !== "portal") return "direct";
  if (state.linuxBackend === "niri") return "niri";
  if (state.linuxBackend === "kde") return "kde";
  if (state.linuxBackend === "hyprland") return "hyprland";
  if (state.linuxBackend === "screenshot-portal") return "portal";
  if (state.linuxBackend === "picker" && state.gnomeExtension?.status === "unsupported")
    return "picker";
  if (state.linuxBackend === "gnome-extension" || state.gnomeExtension) return "gnome";
  return "picker";
}

export function captureSetupAccessReady(state: DesktopSnapShotState): boolean {
  if (state.mode === "unavailable" || state.message) return false;
  const backend = captureSetupBackend(state);
  if (backend === "gnome")
    return state.gnomeExtension?.status === "enabled" && state.linuxBackend === "gnome-extension";
  if (backend === "kde") return state.kdeHelper?.status === "ready";
  if (backend === "hyprland") return state.hyprlandHelper?.status === "ready";
  return true;
}

export function captureSetupMacPermissionsReady(
  state: DesktopSnapShotState,
  includeAccessibility: boolean,
): boolean {
  const permissions = state.macPermissions;
  if (!permissions) return true;
  return permissions.screenRecording && (!includeAccessibility || permissions.accessibility);
}

export function captureSetupCheckMessage(state: DesktopSnapShotState, m: M): string {
  const backend = captureSetupBackend(state);
  const gnome = backend === "gnome";
  if (
    state.message ||
    (gnome && state.gnomeExtension?.status === "error") ||
    (backend === "kde" && state.kdeHelper?.status === "error") ||
    (backend === "hyprland" && state.hyprlandHelper?.status === "error")
  )
    return m(msg("Still unable to check access. See Advanced for help."));
  if (backend === "picker") return m(msg("Ready. You'll choose a window each time."));
  if (gnome && state.gnomeExtension?.status === "restart-required")
    return m(msg("Still waiting for you to sign out and back in."));
  return captureSetupAccessReady(state)
    ? m(msg("Ready. Continue to choose your shortcut."))
    : m(msg("Not ready yet. Finish the step above."));
}

export function captureSetupShortcutReady(state: DesktopSnapShotState, unsaved: boolean): boolean {
  if (unsaved || !captureSetupAccessReady(state)) return false;
  if (state.linuxBackend === "hyprland") return Boolean(state.shortcutActionRegistered);
  return state.linuxBackend === "niri"
    ? Boolean(state.shortcutBinding)
    : state.shortcutRegistered || Boolean(state.shortcutPending);
}

export function captureSetupInitialStep(
  state: DesktopSnapShotState,
  requested: CaptureSetupRequest = "resume",
): CaptureSetupStep {
  if (!captureSetupAccessReady(state)) return "access";
  if (requested === "resume") {
    // Disabled backends have not checked permissions; pickers need an explanation, not an
    // active-window access claim.
    if (
      (state.mode === "direct" && !state.shortcutRegistered) ||
      captureSetupBackend(state) === "picker"
    )
      return "access";
    return "shortcut";
  }
  return requested;
}

/** Closing setup that turned capture on for itself, before it finished, turns capture off again. */
export function captureSetupShouldDisableOnClose(wasEnabled: boolean, completed: boolean): boolean {
  return !wasEnabled && !completed;
}

const GNOME_ACCESS_COPY = {
  "not-installed": {
    title: msg("Install the extension"),
    description: msg(
      "The T3 Code GNOME extension lets you capture other windows and bring them into your draft. Sign out once after installing.",
    ),
  },
  "restart-required": {
    title: msg("Extension installed"),
    description: msg("Save your work, then sign out and back in. Your setup will be waiting here."),
  },
  "update-required": {
    title: msg("Update the extension"),
    description: msg("Install the update, then sign out and back in."),
  },
  "extensions-disabled": {
    title: msg("Allow GNOME extensions"),
    description: msg("Open GNOME Extensions and turn on extensions, then check again."),
  },
  disabled: {
    title: msg("Enable the extension"),
    description: msg("Enable T3 Code SnapShots to start capturing windows."),
  },
  enabled: {
    title: msg("Capture is ready"),
    description: msg("Next, choose your shortcut."),
  },
  unsupported: {
    title: msg("Automatic capture isn't available"),
    description: msg("Use Take snapshot from the command palette to choose a window."),
  },
  error: {
    title: msg("Couldn't set up the extension"),
    description: msg("Check T3 Code SnapShots in GNOME Extensions, then try again."),
  },
};

/** The Access step's heading and explanation for the capture backend in use. */
export function captureSetupAccessCopy(
  state: DesktopSnapShotState,
  macPermissionsReady: boolean,
  m: M,
): { readonly title: string; readonly description: string } {
  const backend = captureSetupBackend(state);
  const extension = state.gnomeExtension;
  const helper = backend === "hyprland" ? state.hyprlandHelper : state.kdeHelper;
  const ready = {
    title: m(msg("Capture is ready")),
    description: m(msg("Next, choose your shortcut.")),
  };
  if (state.message && !state.macPermissions)
    return {
      title: m(msg("Let's try that again")),
      description: m(msg("Couldn't check snapshots. Try again to continue.")),
    };
  if (backend === "gnome" && extension) {
    if (extension.status === "enabled" && !captureSetupAccessReady(state))
      return {
        title: m(msg("Check capture access")),
        description: m(msg("The extension isn't ready yet. Try again in a moment.")),
      };
    const copy = GNOME_ACCESS_COPY[extension.status];
    return { title: m(copy.title), description: m(copy.description) };
  }
  if (backend === "kde" || backend === "hyprland") {
    if (helper?.status === "ready") return ready;
    if (helper?.status === "error")
      return {
        title: m(msg("Let's fix capture access")),
        description: m(msg("Try reinstalling the capture helper, then check again.")),
      };
    return {
      title:
        helper?.status === "update-required"
          ? m(msg("Update the capture helper"))
          : m(msg("Allow snapshots")),
      description: m(
        msg(
          "T3 Code's capture helper lets you capture other apps and return to your draft. It's included with T3 Code.",
        ),
      ),
    };
  }
  if (backend === "niri") return ready;
  if (backend === "picker")
    return {
      title: m(msg("Choose a window each time")),
      description: m(
        msg(
          "Your desktop doesn't support automatic capture. You'll choose the window to capture instead.",
        ),
      ),
    };
  return {
    title: m(msg("Allow snapshots")),
    description:
      backend === "portal"
        ? m(msg("Your desktop may ask for permission when you first capture."))
        : state.macPermissions
          ? macPermissionsReady
            ? m(
                msg(
                  "Test a snapshot of the current window. If macOS asks to bypass its window picker, choose Allow. The test image is discarded.",
                ),
              )
            : m(msg("Allow each permission, then continue."))
          : m(msg("Allow access when prompted to start capturing windows.")),
  };
}

/** What Advanced lists for a step: the error, then (on Access) what the desktop reported. */
export function captureSetupDetails(
  state: DesktopSnapShotState,
  step: CaptureSetupStep,
  error: string | null,
): ReadonlyArray<string> {
  const backend = captureSetupBackend(state);
  const helper = backend === "hyprland" ? state.hyprlandHelper : state.kdeHelper;
  const helperBackend = backend === "kde" || backend === "hyprland";
  const extension = state.gnomeExtension;
  const details = [
    error,
    ...(step === "access"
      ? [
          state.message,
          backend === "gnome" &&
          (extension?.status === "error" || extension?.status === "unsupported")
            ? extension.message
            : null,
          helperBackend && helper?.status === "error" ? helper.message : null,
        ]
      : []),
  ].filter((detail): detail is string => detail !== null);
  return [...new Set(details)];
}

export function snapShotStatus(state: DesktopSnapShotState | null, enabled: boolean, m: M): string {
  if (!state) return m(msg("Checking snapshots…"));
  if (state.mode === "unavailable")
    return state.message ?? m(msg("Not supported on this platform."));
  if (!enabled) return m(msg("Turn this on to set up snapshots."));
  return snapShotSetupSummary(state, m);
}

function snapShotSetupSummary(state: DesktopSnapShotState, m: M): string {
  if (state.message) return m(msg("Capture needs attention"));
  const backend = captureSetupBackend(state);
  if (state.linuxBackend === "hyprland" && state.hyprlandHelper?.status !== "ready")
    return state.hyprlandHelper?.status === "error"
      ? m(msg("Check capture access in setup"))
      : m(msg("Install the capture helper to continue"));
  if (backend === "gnome" && state.gnomeExtension?.status !== "enabled")
    return m(msg("Set up active-window snapshots"));
  if (backend === "kde" && state.kdeHelper?.status !== "ready")
    return state.kdeHelper?.status === "error"
      ? m(msg("Check capture access in setup"))
      : m(msg("Install the capture helper to continue"));
  if (backend === "picker") return m(msg("Manual capture only. You'll choose a window each time"));
  if (state.shortcutPending)
    return state.linuxBackend === "hyprland"
      ? m(msg("Connecting your shortcut…"))
      : m(msg("Waiting for shortcut permission"));
  if (state.shortcutVerified) return m(msg("Ready to capture"));
  if (state.linuxBackend === "niri" && state.shortcutBinding)
    return m(msg("Use your shortcut from another app"));
  if (state.linuxBackend === "hyprland" && state.shortcutActionRegistered)
    return m(msg("Use your shortcut from another app"));
  if (state.shortcutRegistered)
    return state.shortcutLabel ? m(msg("Ready to capture")) : m(msg("Shortcut saved"));
  return m(msg("Finish shortcut setup"));
}

export function snapShotShortcutStatus(state: DesktopSnapShotState | null, m: M): string | null {
  if (!state) return null;
  if (state.linuxBackend === "hyprland") return state.shortcutMessage;
  if (state.shortcutPending) return m(msg("Approve the shortcut permission prompt to continue."));
  if (state.shortcutRegistered) return state.mode === "portal" ? null : m(msg("Shortcut saved."));
  return state.shortcutMessage;
}

export function snapShotSetupButtonLabel(state: DesktopSnapShotState | null, m: M): string {
  if (!state) return m(msg("Continue setup"));
  if (captureSetupAccessReady(state)) return m(msg("Manage capture"));
  const desktop = captureSetupDesktopName(state);
  return desktop ? m(msg`Set up ${{ desktop }} capture`) : m(msg("Continue setup"));
}

export function snapShotSetupComplete(
  state: DesktopSnapShotState | null,
  includeAccessibility: boolean,
): boolean {
  if (state?.windows) return true;
  return (
    state?.macPermissions !== undefined &&
    captureSetupAccessReady(state) &&
    captureSetupMacPermissionsReady(state, includeAccessibility) &&
    state.shortcutRegistered
  );
}

export function snapShotFeedbackUnavailableMessage(
  state: DesktopSnapShotState | null,
  m: M,
): string | undefined {
  if (state?.mode !== "portal" || state.linuxFeedbackAvailable) return undefined;
  if (state.linuxBackend === "hyprland")
    return state.hyprlandHelper?.status === "ready"
      ? m(msg("Capture effects aren't available on this desktop."))
      : m(msg("Install or update the capture helper to enable effects."));
  if (state.linuxBackend === "niri") return m(msg("Capture effects aren't available on Niri."));
  if (state.linuxBackend === "kde")
    return state.kdeHelper?.status === "ready"
      ? m(msg("Capture effects aren't available on this desktop."))
      : m(msg("Install or update the capture helper to enable effects."));
  return state.linuxBackend === "gnome-extension"
    ? m(msg("Update the GNOME extension, then sign out and back in to enable effects."))
    : captureSetupBackend(state) === "gnome"
      ? m(msg("Finish extension setup to enable effects."))
      : m(msg("Capture effects aren't available on this desktop."));
}

export function snapShotDescription(state: DesktopSnapShotState | null, m: M): string {
  return state?.mode === "portal" && captureSetupBackend(state) === "picker"
    ? m(msg("Automatic capture isn't available here. Choose a window instead."))
    : m(msg("Capture a window and attach it to your current draft."));
}

export function snapShotAccessibilityUnavailableMessage(
  state: DesktopSnapShotState | null,
  m: M,
): string | undefined {
  if (state?.mode !== "portal") return undefined;
  if (state.linuxBackend === "picker" || state.linuxBackend === "screenshot-portal")
    return m(msg("This desktop only provides a screenshot."));
  return undefined;
}
