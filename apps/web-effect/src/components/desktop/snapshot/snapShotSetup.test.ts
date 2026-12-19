import { DEFAULT_CLIENT_SETTINGS, type DesktopSnapShotState } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { messagesFor } from "../../../i18n/messages.ts";
import {
  captureSetupAccessCopy,
  captureSetupBackend,
  captureSetupDetails,
  captureSetupInitialStep,
  captureSetupMacPermissionsReady,
  captureSetupShortcutReady,
  captureSetupShouldDisableOnClose,
  snapShotSetupButtonLabel,
  snapShotSetupComplete,
  snapShotStatus,
} from "./snapShotSetup.ts";

const m = messagesFor("en");

const gnome: DesktopSnapShotState = {
  mode: "portal",
  linuxBackend: "gnome-extension",
  shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
  shortcutRegistered: true,
  shortcutMessage: "Requested",
  shortcutVerified: false,
  message: null,
  gnomeExtension: { status: "enabled", message: "Running" },
};

const mac: DesktopSnapShotState = {
  mode: "direct",
  shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
  shortcutRegistered: true,
  shortcutMessage: null,
  message: null,
  macPermissions: { screenRecording: true, accessibility: true },
};

// apps/web's SnapShotSetupDialog.logic.test.ts and SnapShotSettings.logic.test.ts.

it("resumes after login from real extension state without an onboarding-completed flag", () => {
  assert.strictEqual(
    captureSetupInitialStep({
      ...gnome,
      gnomeExtension: { status: "disabled", message: "Enable it" },
    }),
    "access",
  );
  assert.strictEqual(captureSetupInitialStep({ ...gnome, shortcutRegistered: false }), "shortcut");
  assert.strictEqual(captureSetupInitialStep(gnome), "shortcut");
});

it("does not skip native permission setup when capture has not been enabled", () => {
  assert.strictEqual(
    captureSetupInitialStep({
      ...gnome,
      mode: "direct",
      linuxBackend: undefined,
      gnomeExtension: undefined,
      shortcutRegistered: false,
    }),
    "access",
  );
});

it("requires saving a changed chord before finishing setup", () => {
  assert.isFalse(captureSetupShortcutReady(gnome, true));
  assert.isTrue(captureSetupShortcutReady(gnome, false));
  assert.isFalse(captureSetupShortcutReady({ ...gnome, shortcutRegistered: false }, false));
});

it("gates Continue on macOS permissions, requiring accessibility only when app text is on", () => {
  const partial = { ...mac, macPermissions: { screenRecording: true, accessibility: false } };
  assert.isFalse(captureSetupMacPermissionsReady(partial, true));
  assert.isTrue(captureSetupMacPermissionsReady(partial, false));
  assert.isFalse(
    captureSetupMacPermissionsReady(
      { ...mac, macPermissions: { screenRecording: false, accessibility: true } },
      false,
    ),
  );
  assert.isTrue(captureSetupMacPermissionsReady({ ...mac, macPermissions: undefined }, true));
});

it("hides macOS setup only while permissions and the shortcut are all in place", () => {
  assert.isTrue(snapShotSetupComplete(mac, true));
  assert.isFalse(snapShotSetupComplete({ ...mac, macPermissions: undefined }, true));
  assert.isFalse(snapShotSetupComplete({ ...mac, shortcutRegistered: false }, true));
  const revoked = {
    ...mac,
    macPermissions: { screenRecording: true, accessibility: false },
    message: "Allow Accessibility in System Settings, then restart T3 Code.",
  };
  assert.isFalse(snapShotSetupComplete(revoked, true));
  assert.strictEqual(snapShotStatus(revoked, true, m), "Capture needs attention");
  assert.strictEqual(snapShotSetupButtonLabel(revoked, m), "Continue setup");
  assert.isTrue(snapShotSetupComplete({ ...revoked, message: null }, false));
  assert.isTrue(
    snapShotSetupComplete(
      { ...mac, windows: true, macPermissions: undefined, shortcutRegistered: false },
      true,
    ),
  );
});

it("names each Linux backend's Access step as apps/web does", () => {
  const portal = (patch: Partial<DesktopSnapShotState>): DesktopSnapShotState => ({
    ...gnome,
    gnomeExtension: undefined,
    ...patch,
  });
  const copy = (state: DesktopSnapShotState) => captureSetupAccessCopy(state, true, m).title;

  assert.strictEqual(captureSetupBackend(mac), "direct");
  assert.strictEqual(copy(mac), "Allow snapshots");

  const notInstalled = portal({
    linuxBackend: "picker",
    gnomeExtension: { status: "not-installed", message: "" },
  });
  assert.strictEqual(captureSetupBackend(notInstalled), "gnome");
  assert.strictEqual(copy(notInstalled), "Install the extension");
  assert.strictEqual(
    copy(portal({ linuxBackend: "picker", gnomeExtension: { status: "enabled", message: "" } })),
    "Check capture access",
  );

  const kde = portal({ linuxBackend: "kde", kdeHelper: { status: "error", message: "Broken" } });
  assert.strictEqual(copy(kde), "Let's fix capture access");
  assert.deepStrictEqual(captureSetupDetails(kde, "access", "Broken"), ["Broken"]);
  assert.deepStrictEqual(captureSetupDetails(kde, "shortcut", null), []);
  assert.strictEqual(
    copy(
      portal({
        linuxBackend: "hyprland",
        hyprlandHelper: { status: "update-required", message: "" },
      }),
    ),
    "Update the capture helper",
  );
  assert.strictEqual(copy(portal({ linuxBackend: "niri" })), "Capture is ready");
  assert.strictEqual(
    copy(
      portal({
        linuxBackend: "picker",
        gnomeExtension: { status: "unsupported", message: "Old GNOME" },
      }),
    ),
    "Choose a window each time",
  );
  assert.strictEqual(
    captureSetupAccessCopy(portal({ linuxBackend: "screenshot-portal" }), true, m).description,
    "Your desktop may ask for permission when you first capture.",
  );
  assert.strictEqual(
    copy({ ...mac, macPermissions: undefined, message: "Failed" }),
    "Let's try that again",
  );
});

it("turns capture back off only when setup turned it on and was not finished", () => {
  assert.isTrue(captureSetupShouldDisableOnClose(false, false));
  assert.isFalse(captureSetupShouldDisableOnClose(false, true));
  assert.isFalse(captureSetupShouldDisableOnClose(true, false));
});
