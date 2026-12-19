import { DEFAULT_CLIENT_SETTINGS, type DesktopSnapShotState } from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Component } from "effect/ui";
// oxlint-disable-next-line no-restricted-imports -- a scene stands in for the sound menu's kit child
import { Menu, MenuEvents } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../../i18n/I18n.ts";
import { MountPierreDiff } from "../../../lib/pierreDiff.ts";
import { PersistStoredValue } from "../../../lib/storage.ts";
import { Toast } from "../../../ui/index.ts";
import {
  CheckSetupAccess,
  ConfigCommands,
  CopyBinding,
  EnableForSetup,
  PrepareSetup,
  RecheckPermissions,
  RunSetup,
  SaveSettings,
  SnapShotDesktopSettings,
  WaitCopiedReset,
} from "./SnapShotDesktopSettings.ts";
import { Message, type Model, type SetupWizard } from "./snapShotModel.ts";
import { PlaySnapShotSound } from "./snapShotSound.ts";

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
const text = (value: string) => Locator.text(value);

const mac: DesktopSnapShotState = {
  mode: "direct",
  shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
  shortcutRegistered: false,
  shortcutMessage: null,
  message: null,
  macPermissions: { screenRecording: false, accessibility: false },
};

const linux = (patch: Partial<DesktopSnapShotState>): DesktopSnapShotState => ({
  mode: "portal",
  linuxDesktop: "gnome",
  shortcut: {
    key: "2",
    metaKey: false,
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    modKey: false,
  },
  shortcutRegistered: false,
  shortcutMessage: null,
  message: null,
  ...patch,
});

const access = (wasEnabled = false): SetupWizard => ({
  step: "access",
  wasEnabled,
  checking: false,
  checked: false,
  permissionCheckFailed: false,
});

const opened =
  (state: DesktopSnapShotState, wizard: SetupWizard | null, patch: Partial<Model> = {}) =>
  (model: Model): Model => ({
    ...model,
    enabled: true,
    savedShortcut: state.shortcut,
    state,
    wizard,
    ...patch,
  });

/** apps/web's clearSnapShotSetupResume: every way out of setup forgets an interrupted one. */
const CLEARED_RESUME = { key: "t3code:snap-shot-setup-resume:v1", value: null };

const scene = Effect.fnUntraced(function* (
  state: DesktopSnapShotState,
  wizard: SetupWizard | null,
  patch: Partial<Model> = {},
) {
  const s = yield* HtmlScene.make(SnapShotDesktopSettings, {});
  return s.shared(I18n, { locale: "en" }).given(opened(state, wizard, patch));
});

describe("SnapShot setup on macOS", () => {
  it.effect("Access lists each permission and polls macOS until Screen Recording is allowed", () =>
    Effect.gen(function* () {
      const s = yield* scene(
        { ...mac, macPermissions: { screenRecording: false, accessibility: true } },
        access(),
        { enabled: false },
      );
      s.expect(text("Set up snapshots"))
        .toExist()
        .expect(HtmlLocator.role("button", { name: "Access, step 1" }))
        .toHaveAttribute("aria-current", "step")
        .expect(HtmlLocator.role("button", { name: "Shortcut, step 2" }))
        .toHaveAttribute("disabled")
        .expect(text("Allow each permission, then continue."))
        .toExist()
        .expect(text("Screen Recording"))
        .toExist()
        .expect(text("Optional. Include text and controls from the captured app."))
        .toExist()
        .expect(button("Test capture and continue"))
        .toHaveAttribute("disabled")
        .expect(button("Finish later"))
        .toExist();
      assert.include(s.subscriptions, "snap-shot-permissions");

      s.click(button("Allow")).expectExact(RunSetup);
      // macOS can quit the app from this prompt, so setup notes how to resume first.
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        action: "allow-screen-recording",
        resumeWasEnabled: false,
      });
      s.resolve(RunSetup, Message.Settled({ state: null }));

      // A failed poll says so, and Continue waits for the next one.
      s.subscription("snap-shot-permissions", Message.PolledPermissions({ state: null }))
        .expect(text("Could not check permissions. We'll try again automatically."))
        .toExist()
        .subscription(
          "snap-shot-permissions",
          Message.PolledPermissions({
            state: { ...mac, macPermissions: { screenRecording: true, accessibility: true } },
          }),
        )
        .expect(text("Could not check permissions. We'll try again automatically."))
        .toBeAbsent()
        .expect(button("Allow"))
        .toBeAbsent()
        .expect(
          text(
            "Test a snapshot of the current window. If macOS asks to bypass its window picker, choose Allow. The test image is discarded.",
          ),
        )
        .toExist()
        .click(button("Test capture and continue"))
        .expectExact(EnableForSetup);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        testMacCapture: true,
        resumeWasEnabled: false,
        requestPermissions: true,
        includeAccessibility: false,
        turnOn: true,
      });
      // Polling stops while the test capture runs.
      assert.notInclude(s.subscriptions, "snap-shot-permissions");
      s.resolve(
        EnableForSetup,
        Message.EnabledForSetup({
          state: {
            ...mac,
            shortcutRegistered: true,
            macPermissions: { screenRecording: true, accessibility: false },
          },
          verified: true,
        }),
      )
        .expect(text("Choose your shortcut"))
        .toExist()
        .expect(text("Use both Shift keys, or record a different shortcut."))
        .toExist()
        .expect(button(/^Record snapshot shortcut/))
        .toExist()
        .expect(button("Back"))
        .toExist();
      assert.notInclude(s.subscriptions, "snap-shot-permissions");
    }),
  );

  it.effect("Access rechecks macOS when the window is seen or focused again", () =>
    Effect.gen(function* () {
      const s = yield* scene(mac, access());
      // Seeing the window it already saw changes nothing; hiding it skips the check.
      s.visibility(true).expectNone().visibility(false).expectNone();
      s.visibility(true).expectExact(RecheckPermissions);
      s.resolve(
        RecheckPermissions,
        Message.PolledPermissions({
          state: { ...mac, macPermissions: { screenRecording: true, accessibility: false } },
        }),
      )
        .expect(button("Allow"))
        .toExist()
        .fireWindow("focus")
        .expectExact(RecheckPermissions)
        .resolve(RecheckPermissions, Message.PolledPermissions({ state: null }))
        .expect(text("Could not check permissions. We'll try again automatically."))
        .toExist();

      // Off the Access step nothing listens.
      const shortcut = yield* scene(mac, { ...access(), step: "shortcut" });
      assert.notInclude(shortcut.subscriptions, "effect/ui/html/visibility");
    }),
  );

  it.effect("app text makes Accessibility a required permission", () =>
    Effect.gen(function* () {
      const granted = { ...mac, macPermissions: { screenRecording: true, accessibility: false } };
      const s = yield* scene(granted, access(), { includeAccessibility: true });
      s.expect(text("Include text and controls from the captured app."))
        .toExist()
        .expect(button("Test capture and continue"))
        .toHaveAttribute("disabled");
    }),
  );
});

describe("SnapShot setup on Linux", () => {
  it.effect("GNOME without the extension installs it, then waits for a sign-out", () =>
    Effect.gen(function* () {
      const s = yield* scene(
        linux({ linuxBackend: "picker", gnomeExtension: { status: "not-installed", message: "" } }),
        access(),
      );
      s.expect(text("Set up snapshots for GNOME"))
        .toExist()
        .expect(text("Install the extension"))
        .toExist()
        .expect(text("Included with T3 Code. No download needed."))
        .toExist()
        .click(button("Install extension"))
        .expectExact(RunSetup);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        action: "install-extension",
        resumeWasEnabled: null,
      });
      assert.notInclude(s.subscriptions, "snap-shot-permissions");
      s.resolve(
        RunSetup,
        Message.Settled({
          state: linux({
            linuxBackend: "picker",
            gnomeExtension: { status: "restart-required", message: "" },
          }),
        }),
      )
        .expect(text("Extension installed"))
        .toExist()
        .click(button("Check again"))
        .expectExact(CheckSetupAccess)
        .expect(button("Checking…"))
        .toHaveAttribute("disabled")
        .resolve(
          CheckSetupAccess,
          Message.CheckedSetupAccess({
            state: linux({
              linuxBackend: "picker",
              gnomeExtension: { status: "restart-required", message: "" },
            }),
            error: null,
          }),
        )
        .expect(text("Still waiting for you to sign out and back in."))
        .toExist();
    }),
  );

  it.effect("GNOME offers to enable a disabled extension, and to disable a ready one", () =>
    Effect.gen(function* () {
      const disabled = yield* scene(
        linux({ linuxBackend: "picker", gnomeExtension: { status: "disabled", message: "" } }),
        access(),
      );
      disabled.click(button("Enable extension")).expectExact(RunSetup);
      assert.deepStrictEqual(disabled.pending[0]?.command.args, {
        action: "enable-extension",
        resumeWasEnabled: null,
      });
      disabled.resolve(RunSetup, Message.Settled({ state: null }));

      const ready = yield* scene(
        linux({
          linuxBackend: "gnome-extension",
          gnomeExtension: { status: "enabled", message: "" },
        }),
        access(true),
      );
      ready
        .expect(text("Capture is ready"))
        .toExist()
        .expect(button("Disable extension"))
        .toExist()
        .expect(button("Continue"))
        .toExist()
        .expect(Locator.inside(Locator.attr("data-slot", "dialog-footer"), button("Close")))
        .toExist();
    }),
  );

  it.effect("KDE installs its capture helper; a broken one offers a reinstall and a check", () =>
    Effect.gen(function* () {
      const missing = yield* scene(
        linux({
          linuxDesktop: "kde",
          linuxBackend: "kde",
          kdeHelper: { status: "not-installed", message: "" },
        }),
        access(),
      );
      missing
        .expect(text("Set up snapshots for KDE Plasma"))
        .toExist()
        .expect(text("Allow snapshots"))
        .toExist()
        .click(button("Install helper"))
        .expectExact(RunSetup);
      assert.deepStrictEqual(missing.pending[0]?.command.args, {
        action: "install-kde-helper",
        resumeWasEnabled: null,
      });
      missing
        .expect(button("Installing…"))
        .toHaveAttribute("disabled")
        .resolve(RunSetup, Message.Settled({ state: null }));

      const broken = yield* scene(
        linux({
          linuxDesktop: "kde",
          linuxBackend: "kde",
          kdeHelper: { status: "error", message: "D-Bus said no" },
        }),
        access(),
      );
      broken
        .expect(text("Let's fix capture access"))
        .toExist()
        .expect(text("D-Bus said no"))
        .toExist()
        .expect(button("Remove capture helper"))
        .toExist()
        .click(button("Reinstall helper"))
        .expectExact(RunSetup)
        .resolve(RunSetup, Message.Settled({ state: null }))
        .click(button("Check again"))
        .expectExact(CheckSetupAccess)
        .resolve(CheckSetupAccess, Message.CheckedSetupAccess({ state: null, error: "Offline" }))
        .expect(text("Couldn't finish this step. Try again or check Advanced for help."))
        .toExist();
    }),
  );

  it.effect("Hyprland updates an old helper", () =>
    Effect.gen(function* () {
      const s = yield* scene(
        linux({
          linuxDesktop: "hyprland",
          linuxBackend: "hyprland",
          hyprlandHelper: { status: "update-required", message: "" },
        }),
        access(),
      );
      s.expect(text("Update the capture helper"))
        .toExist()
        .click(button("Update helper"))
        .expectExact(RunSetup);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        action: "install-hyprland-helper",
        resumeWasEnabled: null,
      });
      s.resolve(RunSetup, Message.Settled({ state: null }));
    }),
  );

  it.effect("Niri's Shortcut step reviews the config edit instead of recording", () =>
    Effect.gen(function* () {
      const niri = linux({
        linuxDesktop: "niri",
        linuxBackend: "niri",
        shortcutBinding: 'Mod+Shift+2 { spawn "t3"; }',
      });
      const s = yield* scene(niri, { ...access(), step: "shortcut" });
      s.expect(text("Set up snapshots for Niri"))
        .toExist()
        .expect(text("Click the shortcut, then press the keys you want."))
        .toExist()
        .expect(button("Done"))
        .toBeAbsent()
        .expect(button("I've added the shortcut"))
        .toExist()
        .click(button("Review changes"))
        .expectExact(ConfigCommands)
        .resolve(ConfigCommands, Message.ReadConfig({ preview: null }));

      // apps/web's useCopyToClipboard: "Copied" for a moment after the binding is copied.
      s.click(button("Copy shortcut")).expectExact(CopyBinding);
      assert.deepStrictEqual(s.pending[0]?.command.args, { text: niri.shortcutBinding });
      s.resolve(CopyBinding, Message.CopiedBinding({ copied: true }))
        .expect(button("Copied"))
        .toExist()
        .expectExact(WaitCopiedReset)
        .resolve(WaitCopiedReset, Message.ResetCopiedBinding())
        .expect(button("Copy shortcut"))
        .toExist();

      const first = yield* scene(niri, access());
      first.expect(text("Capture is ready")).toExist().expect(button("Continue")).toExist();
    }),
  );

  it.effect("a screenshot portal and a window picker explain what capture can do", () =>
    Effect.gen(function* () {
      const portal = yield* scene(linux({ linuxBackend: "screenshot-portal" }), access());
      portal
        .expect(text("Your desktop may ask for permission when you first capture."))
        .toExist()
        .expect(button("Continue"))
        .toExist();

      const picker = yield* scene(
        linux({
          linuxBackend: "picker",
          gnomeExtension: { status: "unsupported", message: "GNOME 40 is too old" },
        }),
        access(),
      );
      picker
        .expect(text("Choose a window each time"))
        .toExist()
        .expect(button("Continue"))
        .toExist();
    }),
  );
});

describe("Opening and closing SnapShot setup", () => {
  it.effect("turning capture on without a window list opens setup instead of saving", () =>
    Effect.gen(function* () {
      const s = yield* scene(mac, null, { enabled: false });
      s.click(HtmlLocator.role("switch", { name: "Enable snapshots" })).expectExact(PrepareSetup);
      assert.deepStrictEqual(s.pending[0]?.command.args, { requested: "resume", enabled: false });
      s.resolve(
        PrepareSetup,
        Message.OpenedSetup({ step: "access", wasEnabled: false, state: mac, error: null }),
      )
        .expect(HtmlLocator.role("switch", { name: "Enable snapshots" }))
        .toHaveAttribute("aria-checked", "true")
        .expect(button("Finish later"))
        .toExist();

      const windows = yield* scene({ ...mac, windows: true }, null, { enabled: false });
      windows
        .click(HtmlLocator.role("switch", { name: "Enable snapshots" }))
        .expectExact(SaveSettings);
      assert.deepStrictEqual(windows.pending[0]?.command.args, {
        enabled: true,
        requestPermissions: false,
      });
      windows.resolve(SaveSettings, Message.Settled({ state: null }));
    }),
  );

  it.effect("the page's setup button and a managed shortcut's Change shortcut open setup", () =>
    Effect.gen(function* () {
      const s = yield* scene(mac, null);
      s.click(button("Manage capture")).expectExact(PrepareSetup);
      assert.deepStrictEqual(s.pending[0]?.command.args, { requested: "resume", enabled: true });
      // Outside setup a failure is apps/web's error toast.
      s.resolve(PrepareSetup, Message.Failed({ failure: "check", message: "Offline" })).sent(
        Toast.Owner,
        Toast.add({
          id: "snap-shot-setup-error",
          variant: "error",
          title: "Couldn't check capture setup",
          description: "Offline",
        }),
      );

      const niri = yield* scene(
        linux({ linuxDesktop: "niri", linuxBackend: "niri", shortcutRegistered: true }),
        null,
      );
      niri
        .expect(button("Set up Niri capture"))
        .toBeAbsent()
        .click(button("Change shortcut"))
        .expectExact(PrepareSetup);
      assert.deepStrictEqual(niri.pending[0]?.command.args, {
        requested: "shortcut",
        enabled: true,
      });
      niri.resolve(PrepareSetup, Message.Failed({ failure: "check", message: "Offline" })).sent(
        Toast.Owner,
        Toast.add({
          id: "snap-shot-setup-error",
          variant: "error",
          title: "Couldn't check capture setup",
          description: "Offline",
        }),
      );
    }),
  );

  it.effect("Finish later turns capture back off when setup turned it on", () =>
    Effect.gen(function* () {
      const s = yield* scene(mac, access(false));
      s.click(button("Finish later")).expectExact(SaveSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        enabled: false,
        requestPermissions: false,
        after: "close-setup",
      });
      s.resolve(SaveSettings, Message.ClosedSetup({ state: null })).expectExact(PersistStoredValue);
      assert.deepStrictEqual(s.pending[0]?.command.args, CLEARED_RESUME);
      s.resolve(PersistStoredValue, Component.noop).expect(button("Finish later")).toBeAbsent();

      // A failed save keeps setup open, with the error.
      const failed = yield* scene(mac, access(false));
      failed
        .click(button("Finish later"))
        .resolve(SaveSettings, Message.Failed({ failure: "save", message: "Disk full" }))
        .expect(button("Finish later"))
        .toExist()
        .expect(text("Disk full"))
        .toExist();
    }),
  );

  it.effect("Close leaves capture on when it was on before setup", () =>
    Effect.gen(function* () {
      const s = yield* scene(mac, access(true));
      s.click(
        Locator.inside(Locator.attr("data-slot", "dialog-footer"), button("Close")),
      ).expectExact(PersistStoredValue);
      assert.deepStrictEqual(s.pending[0]?.command.args, CLEARED_RESUME);
      s.resolve(PersistStoredValue, Component.noop)
        .expect(button("Test capture and continue"))
        .toBeAbsent();
    }),
  );

  it.effect("Done finishes setup without turning capture off, and a new shortcut saves first", () =>
    Effect.gen(function* () {
      const ready = { ...mac, shortcutRegistered: true, macPermissions: undefined };
      const done = yield* scene(ready, { ...access(false), step: "shortcut" });
      done
        .click(button("Done"))
        .expectExact(PersistStoredValue)
        .resolve(PersistStoredValue, Component.noop)
        .expect(button("Done"))
        .toBeAbsent();

      const changed = yield* scene(
        ready,
        { ...access(false), step: "shortcut" },
        {
          candidate: {
            key: "3",
            metaKey: false,
            ctrlKey: true,
            shiftKey: true,
            altKey: false,
            modKey: false,
          },
          check: {
            shortcut: {
              key: "3",
              metaKey: false,
              ctrlKey: true,
              shiftKey: true,
              altKey: false,
              modKey: false,
            },
            availability: { available: true, message: null },
          },
        },
      );
      changed
        .expect(text("Ready to save."))
        .toExist()
        .click(button("Save and finish"))
        .expectExact(SaveSettings);
      assert.deepInclude(changed.pending[0]?.command.args, {
        requestPermissions: false,
        after: "finish-setup",
      });
      changed
        .resolve(SaveSettings, Message.SavedSetupShortcut({ state: ready }))
        .expectExact(PersistStoredValue)
        .resolve(PersistStoredValue, Component.noop)
        .expect(button("Save and finish"))
        .toBeAbsent();
    }),
  );

  it.effect("a clean Hyprland install finishes setup with apps/web's toast", () =>
    Effect.gen(function* () {
      const hyprland = linux({
        linuxDesktop: "hyprland",
        linuxBackend: "hyprland",
        hyprlandHelper: { status: "ready", message: "" },
      });
      const s = yield* scene(
        hyprland,
        { ...access(), step: "shortcut" },
        {
          config: {
            preview: {
              id: "preview-1",
              operation: "install",
              path: "~/.config/hypr/hyprland.conf",
              resolvedPath: "~/.config/hypr/hyprland.conf",
              before: "",
              after: "bind = CTRL SHIFT, 2, exec, t3",
              shortcut: "Ctrl+Shift+2",
            },
            result: null,
            error: null,
            working: null,
            keys: null,
            customFile: false,
          },
          appearance: "dark",
        },
      );
      // apps/web's FileDiff: the edit renders as a wrapped, unified diff with its file header.
      s.expectMount(
        Locator.attr("aria-label", "Shortcut changes"),
        MountPierreDiff({
          fileName: "~/.config/hypr/hyprland.conf",
          diffStr: "",
          oldStr: "",
          newStr: "bind = CTRL SHIFT, 2, exec, t3",
          theme: "dark",
          diffStyle: "unified",
          overflow: "wrap",
          fileHeader: true,
        }),
      )
        .click(button("Save shortcut"))
        .expectExact(ConfigCommands)
        .resolve(
          ConfigCommands,
          Message.AppliedConfig({
            result: { backupPath: null, warning: null },
            state: null,
          }),
        )
        .sent(
          Toast.Owner,
          Toast.add({
            id: "snap-shot-shortcut-saved",
            variant: "success",
            title: "Shortcut saved",
            description: "Use Ctrl+Shift+2 from another app.",
          }),
        )
        .expectExact(PersistStoredValue)
        .resolve(PersistStoredValue, Component.noop)
        .expect(button("Save shortcut"))
        .toBeAbsent();
    }),
  );
});

describe("SnapShot sound and flash", () => {
  const ready = { ...mac, shortcutRegistered: true, macPermissions: undefined, windows: true };

  it.effect("the sound menu picks Off or a sound, and its play buttons play without saving", () =>
    Effect.gen(function* () {
      const s = yield* scene(ready, null);
      // apps/web's <T>Whoosh <span>(Default)</span></T>: the marker reads quieter than the name.
      s.expect(button("Snapshot sound: Whoosh (Default)"))
        .toHaveText("Whoosh (Default)")
        .expect(
          Locator.inside(
            button("Snapshot sound: Whoosh (Default)"),
            Locator.and(Locator.attr("class", "text-muted-foreground"), Locator.text("(Default)")),
          ),
        )
        .toHaveCount(1)
        .childEmit(Menu, "snap-shot-sound", MenuEvents.Picked({ value: "play:camera-shutter" }))
        .expectExact(PlaySnapShotSound);
      assert.deepStrictEqual(s.pending[0]?.command.args, { sound: "camera-shutter" });
      s.resolve(PlaySnapShotSound, Component.noop)
        .childEmit(Menu, "snap-shot-sound", MenuEvents.Picked({ value: "camera-shutter" }))
        .expectExact(SaveSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        playSound: true,
        sound: "camera-shutter",
        requestPermissions: false,
      });
      s.resolve(SaveSettings, Message.Settled({ state: null }))
        .childEmit(Menu, "snap-shot-sound", MenuEvents.Picked({ value: "off" }))
        .expectExact(SaveSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        playSound: false,
        requestPermissions: false,
      });
      s.resolve(SaveSettings, Message.Settled({ state: null }));

      const silent = yield* scene(ready, null, { playSound: false, sound: "camera-shutter" });
      silent.expect(button("Snapshot sound: Off")).toExist();
    }),
  );

  it.effect("Flash turns off, and is unavailable where the desktop draws no capture overlay", () =>
    Effect.gen(function* () {
      const s = yield* scene(ready, null);
      s.expect(text("Capture flash")).toExist();
      s.click(HtmlLocator.role("switch", { name: "Flash captured window" })).expectExact(
        SaveSettings,
      );
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        flash: false,
        requestPermissions: false,
      });
      s.resolve(SaveSettings, Message.Settled({ state: null }));

      const niri = yield* scene(
        linux({ linuxDesktop: "niri", linuxBackend: "niri", shortcutRegistered: true }),
        null,
      );
      niri
        .expect(HtmlLocator.role("switch", { name: "Flash captured window" }))
        .toHaveAttributes({ "aria-checked": "false", disabled: "" })
        .expect(Locator.text("Capture effects aren't available on Niri."))
        .toHaveCount(2);
    }),
  );
});

describe("SnapShot errors outside setup", () => {
  it.effect("a failed shortcut-permission request is a toast, and the page keeps its status", () =>
    Effect.gen(function* () {
      const portal = linux({
        linuxBackend: "screenshot-portal",
        shortcutRegistered: true,
        shortcutCanRetry: true,
      });
      const s = yield* scene(portal, null);
      s.click(button("Shortcut permissions"))
        .expectExact(RunSetup)
        .resolve(RunSetup, Message.Failed({ failure: "shortcut-permissions", message: "" }))
        .sent(
          Toast.Owner,
          Toast.add({
            id: "snap-shot-setup-error",
            variant: "error",
            title: "Couldn't open shortcut permissions",
            description: "Try again.",
          }),
        )
        .expect(text("Ready to capture"))
        .toBeAbsent()
        .expect(text("Shortcut saved"))
        .toExist();
    }),
  );

  it.effect("a failed background check shows on the row until a check succeeds", () =>
    Effect.gen(function* () {
      const s = yield* scene(mac, null);
      s.subscription("snap-shot-state", Message.FailedRefresh({ message: "Desktop went away" }))
        .expect(text("Couldn't check capture setup. Desktop went away"))
        .toExist()
        .subscription("snap-shot-state", Message.ReceivedState({ state: mac }))
        .expect(text("Couldn't check capture setup. Desktop went away"))
        .toBeAbsent();
    }),
  );
});
