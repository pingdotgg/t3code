import { type DesktopSnapShotSetupAction, type DesktopSnapShotState } from "@t3tools/contracts/ipc";
import { isModifierPairShortcut } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { CircleCheck } from "lucide";

import { Button, Dialog, LucideIcon, WizardSteps } from "../../../ui/index.ts";
import {
  canSaveShortcut,
  type H,
  Message,
  type Model,
  type SetupWizard,
  shortcutChanged,
  shortcutStatusText,
  wizardBusy,
} from "./snapShotModel.ts";
import {
  captureSetupAccessCopy,
  captureSetupAccessReady,
  captureSetupBackend,
  captureSetupCheckMessage,
  captureSetupDesktopName,
  captureSetupDetails,
  captureSetupShortcutReady,
  snapShotShortcutStatus,
} from "./snapShotSetup.ts";
import { CaptureShortcutConfig, ShortcutRecorder } from "./SnapShotShortcutViews.ts";

const SETUP_STEPS = [
  { id: "access", label: msg({ context: "setup step: capture permissions" })`Access` },
  { id: "shortcut", label: msg({ context: "setup step: keyboard shortcut" })`Shortcut` },
] as const;

const svgSrc = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

// apps/web's MacScreenRecordingIcon and MacAccessibilityIcon (System Settings' own icons).
const MAC_SCREEN_RECORDING_ICON = svgSrc(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="#ff6972"/><stop offset="1" stop-color="#ff2938"/></linearGradient></defs><rect x="0.5" y="0.5" width="31" height="31" rx="7" fill="url(#g)" stroke="#ffffff40"/><circle cx="16" cy="16" r="10" fill="none" stroke="#fff" stroke-width="2"/><circle cx="16" cy="16" r="4.5" fill="#fff"/></svg>`,
);
const MAC_ACCESSIBILITY_ICON = svgSrc(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="#48b6ff"/><stop offset="1" stop-color="#0085ff"/></linearGradient></defs><rect x="0.5" y="0.5" width="31" height="31" rx="7" fill="url(#g)" stroke="#ffffff40"/><circle cx="16" cy="16" r="10" fill="none" stroke="#fff" stroke-width="1.75"/><circle cx="16" cy="10" r="1.6" fill="#fff"/><path d="m10 13 6 1 6-1M16 14v4m0 0-2.5 6m2.5-6 2.5 6" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
);

/** apps/web's PermissionChecklist: one row per permission, with Allow until it is granted. */
const PermissionChecklist = (
  h: H,
  m: M,
  busy: boolean,
  permissions: ReadonlyArray<{
    readonly id: string;
    readonly icon: string;
    readonly title: string;
    readonly description: string;
    readonly granted: boolean;
    readonly action: DesktopSnapShotSetupAction;
  }>,
) =>
  h.div.class("space-y-2").children(
    permissions.map((permission) =>
      h.div
        .key(permission.id)
        .class("flex items-center gap-3 rounded-lg border px-3 py-2")
        .children(
          h.img
            .attr("src", permission.icon)
            .attr("alt", "")
            .attr("aria-hidden", "true")
            .class("size-8 shrink-0 drop-shadow-sm"),
          h.div
            .class("min-w-0 flex-1")
            .children(
              h.p.class("font-medium").children(permission.title),
              h.p.class("text-xs text-muted-foreground").children(permission.description),
            ),
          permission.granted
            ? h.span
                .attr("role", "status")
                .class("flex items-center gap-1 text-xs text-success")
                .children(
                  LucideIcon(h, CircleCheck, { size: 16 }),
                  m(msg({ context: "permission status" })`Allowed`),
                )
            : Button(h, {
                size: "xs",
                variant: "outline",
                disabled: busy,
                onPress: Message.PressedSetup({ action: permission.action }),
              }).children(m(msg({ context: "verb, grant a permission" })`Allow`)),
        ),
    ),
  );

/** Whether macOS has what capture needs: Screen Recording, plus Accessibility for app text. */
export function wizardMacPermissionsReady(model: Model, wizard: SetupWizard): boolean {
  const permissions = model.state?.macPermissions;
  if (!permissions) return true;
  return (
    !wizard.permissionCheckFailed &&
    permissions.screenRecording &&
    (!model.includeAccessibility || permissions.accessibility)
  );
}

/**
 * apps/web's SnapShotSetupDialog: Access (permissions, or the Linux extension or helper), then
 * Shortcut (the recorder, or on Niri and Hyprland the reviewed config edit).
 */
export function SnapShotSetupDialog(
  h: H,
  m: M,
  model: Model,
  wizard: SetupWizard,
  state: DesktopSnapShotState,
) {
  const { step } = wizard;
  const busy = wizardBusy(model);
  const actionBusy = model.busy;
  // apps/web's `setupError ?? refreshError`.
  const error = model.error ?? model.refreshError;
  const backend = captureSetupBackend(state);
  const configShortcut = backend === "niri" || backend === "hyprland";
  const desktop = captureSetupDesktopName(state);
  const extension = state.gnomeExtension;
  const helper = backend === "hyprland" ? state.hyprlandHelper : state.kdeHelper;
  const helperBackend = backend === "kde" || backend === "hyprland";
  const installHelper = backend === "hyprland" ? "install-hyprland-helper" : "install-kde-helper";
  const removeHelper = backend === "hyprland" ? "remove-hyprland-helper" : "remove-kde-helper";
  const accessReady = captureSetupAccessReady(state);
  const macPermissions = state.macPermissions;
  const macPermissionsReady = wizardMacPermissionsReady(model, wizard);
  const changed = shortcutChanged(model);
  const shortcutReady = captureSetupShortcutReady(state, changed);
  const install = extension?.status === "not-installed" || extension?.status === "update-required";
  const enable = extension?.status === "disabled";
  const accessCopy = captureSetupAccessCopy(state, macPermissionsReady, m);
  const title = step === "access" ? accessCopy.title : m(msg("Choose your shortcut"));
  const description =
    step === "access"
      ? accessCopy.description
      : configShortcut
        ? m(msg("Click the shortcut, then press the keys you want."))
        : state.mode === "portal"
          ? m(msg("Choose your keys, then approve the permission prompt if asked."))
          : m(msg("Use both Shift keys, or record a different shortcut."));
  const stepIndex = SETUP_STEPS.findIndex(({ id }) => id === step);
  const details = captureSetupDetails(state, step, error);
  const showChecked = wizard.checked && !busy && error === null;
  const advancedHelp = step === "access" && (backend === "gnome" || helperBackend);
  const shortcutStatus = shortcutStatusText(model, state, snapShotShortcutStatus(state, m), m);

  const accessBody = [
    h.p
      .key("checked")
      .attr("role", "status")
      .attr("aria-atomic", "true")
      .class(showChecked ? "text-xs text-muted-foreground" : "sr-only")
      .children(showChecked ? captureSetupCheckMessage(state, m) : null),
    macPermissions
      ? h.div.key("permissions").children(
          PermissionChecklist(h, m, busy, [
            {
              id: "screenRecording",
              icon: MAC_SCREEN_RECORDING_ICON,
              title: m(msg("Screen Recording")),
              description: m(msg("Capture the window you're using.")),
              granted: macPermissions.screenRecording,
              action: "allow-screen-recording",
            },
            {
              id: "accessibility",
              icon: MAC_ACCESSIBILITY_ICON,
              title: m(msg("Accessibility")),
              description: model.includeAccessibility
                ? m(msg("Include text and controls from the captured app."))
                : m(msg("Optional. Include text and controls from the captured app.")),
              granted: macPermissions.accessibility,
              action: "allow-accessibility",
            },
          ]),
        )
      : null,
    wizard.permissionCheckFailed && macPermissions
      ? h.p
          .key("permission-error")
          .attr("role", "status")
          .class("text-xs text-muted-foreground")
          .children(m(msg("Could not check permissions. We'll try again automatically.")))
      : null,
    helperBackend && helper?.status === "error"
      ? h.div.key("reinstall").children(
          Button(h, {
            size: "xs",
            variant: "outline",
            disabled: busy,
            onPress: Message.PressedSetup({ action: installHelper }),
          }).children(m(msg("Reinstall helper"))),
        )
      : null,
  ];

  const shortcutBody = configShortcut
    ? [
        h.div
          .key("config")
          .children(
            CaptureShortcutConfig(
              h,
              m,
              model,
              state,
              actionBusy || wizard.checking || !accessReady,
            ),
          ),
      ]
    : [
        h.div
          .key("recorder")
          .class("space-y-3")
          .children(
            h.div.children(
              ShortcutRecorder(h, m, model, {
                target: "settings",
                shown: changed ? model.candidate : (state.shortcut ?? model.savedShortcut),
                label: changed ? null : (state.shortcutLabel ?? null),
                disabled: actionBusy,
                allowModifierPairs: state.mode !== "portal",
              }),
            ),
            shortcutStatus
              ? h.p
                  .attr("role", "status")
                  .class("text-xs text-muted-foreground")
                  .children(shortcutStatus)
              : null,
            !changed &&
              !state.shortcutRegistered &&
              !state.shortcutPending &&
              state.shortcutCanRetry !== false &&
              !isModifierPairShortcut(state.shortcut)
              ? Button(h, {
                  variant: "ghost",
                  size: "sm",
                  disabled: busy,
                  onPress: Message.PressedSetup({ action: "retry-shortcut" }),
                }).children(
                  state.mode === "portal" ? m(msg("Shortcut permissions")) : m(msg("Try again")),
                )
              : null,
          ),
      ];

  const accessPrimary = () => {
    if (helperBackend && !accessReady && helper?.status !== "ready") {
      return Button(h, {
        disabled: busy,
        onPress:
          helper?.status === "error"
            ? Message.PressedSetupCheckAgain()
            : Message.PressedSetup({ action: installHelper }),
      })
        .attr("aria-busy", busy ? "true" : "false")
        .children(
          wizard.checking
            ? m(msg("Checking…"))
            : busy
              ? m(msg("Installing…"))
              : helper?.status === "error"
                ? m(msg("Check again"))
                : helper?.status === "update-required"
                  ? m(msg("Update helper"))
                  : m(msg("Install helper")),
        );
    }
    if (backend === "gnome" && !accessReady && extension?.status !== "enabled") {
      return Button(h, {
        disabled: busy,
        onPress: install
          ? Message.PressedSetup({ action: "install-extension" })
          : enable
            ? Message.PressedSetup({ action: "enable-extension" })
            : Message.PressedSetupCheckAgain(),
      })
        .attr("aria-busy", wizard.checking ? "true" : "false")
        .children(
          wizard.checking
            ? m(msg("Checking…"))
            : busy
              ? install
                ? m(msg("Installing…"))
                : enable
                  ? m(msg("Enabling…"))
                  : m(msg("Working…"))
              : install
                ? extension?.status === "update-required"
                  ? m(msg("Update extension"))
                  : m(msg("Install extension"))
                : enable
                  ? m(msg("Enable extension"))
                  : m(msg("Check again")),
        );
    }
    // apps/web's PermissionContinueButton: waits for every permission the capture needs.
    return Button(h, {
      disabled: !macPermissionsReady || busy,
      onPress: Message.PressedSetupContinue(),
    }).children(
      busy
        ? m(msg("Working…"))
        : macPermissions
          ? m(msg("Test capture and continue"))
          : backend === "direct"
            ? m(msg("Allow capture"))
            : !accessReady
              ? m(msg("Try again"))
              : m(msg("Continue")),
    );
  };

  return Dialog.Root(h, {
    key: "snap-shot-setup",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => (busy ? undefined : Message.PressedCloseSetup({ completed: false })),
    }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "xl",
        showClose: !busy,
        resolve: m,
        children: [
          h.div.class("flex min-h-0 flex-col overflow-x-clip").children(
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(
                desktop ? m(msg`Set up snapshots for ${{ desktop }}`) : m(msg("Set up snapshots")),
              ),
              WizardSteps(h, {
                steps: SETUP_STEPS.map((item) => m(item.label)),
                currentStep: stepIndex,
                resolve: m,
                isStepDisabled: (index) => busy || index > stepIndex,
                onStepChange: (index) =>
                  Message.PressedSetupStep({ step: SETUP_STEPS[index]?.id ?? step }),
              }),
            ),
            Dialog.Panel(h, { variant: "wizard" }).children(
              h.div.class("space-y-4 text-sm").children(
                h.div
                  .key("heading")
                  .class("space-y-2")
                  .attr("aria-live", "polite")
                  .children(
                    h.h3.class("flex items-center gap-2 font-medium").children(title),
                    Dialog.Description(h, dialog).children(description),
                  ),
                ...(step === "access" ? accessBody : shortcutBody),
                step === "shortcut" && !accessReady
                  ? h.p
                      .key("needs-access")
                      .attr("role", "alert")
                      .class("text-destructive")
                      .children(m(msg("Capture needs attention. Go back to check access.")))
                  : null,
                error !== null
                  ? h.p
                      .key("error")
                      .attr("role", "alert")
                      .class("text-destructive")
                      .children(
                        m(msg("Couldn't finish this step. Try again or check Advanced for help.")),
                      )
                  : null,
                details.length > 0 || advancedHelp
                  ? h.details
                      .key("advanced")
                      .class("text-xs text-muted-foreground")
                      .children(
                        h.summary.class("cursor-pointer").children(m(msg("Advanced"))),
                        h.div.class("mt-3 space-y-3").children(
                          details.map((detail) =>
                            h.p.key(detail).class("break-words").children(detail),
                          ),
                          advancedHelp
                            ? h.p
                                .key("included")
                                .children(m(msg("Included with T3 Code. No download needed.")))
                            : null,
                          step === "access" &&
                            backend === "gnome" &&
                            extension?.status === "enabled"
                            ? h.div.key("disable-extension").children(
                                Button(h, {
                                  size: "xs",
                                  variant: "ghost",
                                  disabled: busy,
                                  onPress: Message.PressedSetup({ action: "disable-extension" }),
                                }).children(m(msg("Disable extension"))),
                              )
                            : null,
                          step === "access" && helperBackend && helper?.status !== "not-installed"
                            ? h.div.key("remove-helper").children(
                                Button(h, {
                                  size: "xs",
                                  variant: "ghost",
                                  disabled: busy,
                                  onPress: Message.PressedSetup({ action: removeHelper }),
                                }).children(m(msg("Remove capture helper"))),
                              )
                            : null,
                        ),
                      )
                  : null,
              ),
            ),
            Dialog.Footer(h, { variant: "bare" }).children(
              step !== "access"
                ? Button(h, {
                    variant: "ghost",
                    disabled: busy,
                    onPress: Message.PressedSetupStep({ step: "access" }),
                  }).children(m(msg("Back")))
                : null,
              Button(h, {
                variant: "ghost",
                disabled: busy,
                onPress: Message.PressedCloseSetup({ completed: false }),
              }).children(wizard.wasEnabled ? m(msg("Close")) : m(msg("Finish later"))),
              step === "access"
                ? accessPrimary()
                : !configShortcut
                  ? Button(h, {
                      disabled:
                        busy ||
                        !accessReady ||
                        (changed ? !canSaveShortcut(model) : !shortcutReady),
                      onPress: Message.PressedSetupFinish(),
                    }).children(
                      busy
                        ? m(msg("Saving…"))
                        : changed
                          ? m(msg("Save and finish"))
                          : m(msg("Done")),
                    )
                  : null,
            ),
          ),
        ],
      }),
  });
}
