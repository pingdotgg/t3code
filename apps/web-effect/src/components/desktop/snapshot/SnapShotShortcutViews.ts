import {
  type DesktopSnapShotState,
  isModifierPairShortcut,
  type SnapShotShortcut,
} from "@t3tools/contracts";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { Button } from "../../../ui/index.ts";
import { currentPlatform } from "../../settings/CoreKeybindingsLogic.ts";
import { type H, Message, type Model, type RecorderTarget } from "./snapShotModel.ts";
import { configChangeLines, formatSnapShotShortcutLabel } from "./snapShotShortcut.ts";

const DEFAULT_CONFIG_SHORTCUT = parseKeybindingShortcut("Ctrl+Shift+2");

/** apps/web's useSnapShotShortcutRecorder button. */
export function ShortcutRecorder(
  h: H,
  m: M,
  model: Model,
  options: {
    readonly target: RecorderTarget;
    readonly shown: SnapShotShortcut | null;
    /** The desktop's own label for the registered shortcut, shown as is. */
    readonly label: string | null;
    readonly disabled: boolean;
    readonly allowModifierPairs: boolean;
  },
) {
  const { target, shown, label, disabled, allowModifierPairs } = options;
  const platform = currentPlatform();
  const recording = model.recording === target;
  const text = recording
    ? m(msg("Press shortcut…"))
    : label !== null
      ? label
      : shown === null
        ? m(msg("Change shortcut"))
        : !allowModifierPairs && isModifierPairShortcut(shown)
          ? m(msg("Choose shortcut"))
          : formatSnapShotShortcutLabel(shown, platform);
  // Pressing the button focuses it, so the keys that follow arrive here.
  return Button(h, {
    size: "xs",
    variant: recording ? "secondary" : "outline",
    disabled,
    onPress: Message.PressedRecord({ target }),
  })
    .key(`${target}-recorder`)
    .attr("data-keybinding-capture", "")
    .attr("aria-pressed", recording ? "true" : "false")
    .attr(
      "aria-label",
      shown === null
        ? m(msg("Change snapshot shortcut"))
        : m(
            msg`Record snapshot shortcut, currently ${{ shortcut: label ?? formatSnapShotShortcutLabel(shown, platform) }}`,
          ),
    )
    .on(
      "keydown",
      (press) =>
        Message.PressedRecorderKey({
          key: press.key,
          code: press.code,
          meta: press.meta,
          ctrl: press.ctrl,
          alt: press.alt,
          shift: press.shift,
          repeat: press.repeat,
        }),
      { preventDefault: recording },
    )
    .on("keyup", (press) => Message.ReleasedRecorderKey({ code: press.code }))
    .on("blur", Message.BlurredRecorder())
    .children(text);
}

/**
 * apps/web's CaptureShortcutConfig: on Niri and Hyprland the shortcut lives in the desktop's own
 * config file, so T3 Code previews the edit, and writes it (with a backup) only once reviewed.
 */
export function CaptureShortcutConfig(
  h: H,
  m: M,
  model: Model,
  state: DesktopSnapShotState,
  disabled: boolean,
) {
  const { preview, result, error, working, keys } = model.config;
  const busy = disabled || working !== null;
  const actionBusy = busy || model.recording !== null;
  const changed = preview !== null && preview.before !== preview.after;
  const niri = state.linuxBackend === "niri";
  const desktop = niri ? "Niri" : "Hyprland";
  const shortcutKeys = (keys ?? preview?.shortcut)?.trim();
  const shown =
    (shortcutKeys ? parseKeybindingShortcut(shortcutKeys.replace(/super/gi, "meta")) : null) ??
    DEFAULT_CONFIG_SHORTCUT;
  const text = (className: string, content: string) => h.p.class(className).children(content);
  const muted = "text-muted-foreground";
  return h.div.class("space-y-4 text-sm").children(
    result === null
      ? h.div.class("flex items-center justify-between gap-3").children(
          h.span.children(m(msg("Shortcut"))),
          ShortcutRecorder(h, m, model, {
            target: "config",
            shown,
            label: null,
            disabled: busy,
            allowModifierPairs: false,
          }),
        )
      : null,
    model.recording === "config"
      ? text("text-xs text-muted-foreground", m(msg("Press your shortcut. Esc cancels."))).attr(
          "role",
          "status",
        )
      : null,
    result !== null
      ? text(
          "",
          result.warning
            ? m(msg("Saved, but the shortcut needs attention. Check Advanced for help."))
            : preview?.operation === "remove"
              ? m(msg("Shortcut removed."))
              : m(
                  msg`Use ${{ shortcut: preview?.shortcut ?? "" }} from another app to capture a window.`,
                ),
        ).attr("role", "status")
      : preview !== null
        ? h.div.class("space-y-4").children(
            text(
              muted,
              changed
                ? preview.operation === "remove"
                  ? m(msg("Review the change below to remove your shortcut."))
                  : m(msg("Review the change below, then save your shortcut."))
                : preview.operation === "remove"
                  ? m(msg("There's no capture shortcut to remove."))
                  : m(msg("This shortcut is already set up.")),
            ),
            changed
              ? h.pre
                  .class("max-h-80 overflow-auto rounded-lg border p-2 font-mono text-xs")
                  .attr("aria-label", m(msg("Shortcut changes")))
                  .children(
                    configChangeLines(preview.before, preview.after).map((line, index) =>
                      h.div
                        .key(`${index}`)
                        .class(
                          "whitespace-pre-wrap break-all",
                          line.kind === "added"
                            ? "bg-success/10 text-success-foreground"
                            : line.kind === "removed"
                              ? "bg-destructive/10 text-destructive-foreground"
                              : "text-muted-foreground",
                        )
                        .children(
                          `${line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "} ${line.text}`,
                        ),
                    ),
                  )
              : null,
            changed
              ? text(
                  "text-xs text-muted-foreground",
                  m(msg("Only these changes will be saved. We'll keep a backup.")),
                )
              : null,
            h.div.class("flex gap-2").children(
              changed || preview.operation === "install"
                ? Button(h, {
                    disabled:
                      actionBusy ||
                      (preview.operation === "install" && state.shortcutActionRegistered === false),
                    onPress: Message.PressedApplyConfig(),
                  })
                    .attr("aria-busy", working === "writing" ? "true" : "false")
                    .children(
                      working === "writing"
                        ? m(msg("Saving…"))
                        : changed
                          ? preview.operation === "install"
                            ? m(msg("Save shortcut"))
                            : m(msg("Remove shortcut"))
                          : m(msg("Done")),
                    )
                : null,
              Button(h, {
                variant: "ghost",
                disabled: actionBusy,
                onPress: Message.PressedDismissPreview(),
              }).children(m(msg("Cancel"))),
            ),
          )
        : h.div.class("space-y-4").children(
            text(
              muted,
              m(
                msg(
                  "Allow T3 Code to read your desktop settings. You'll review any changes here before saving.",
                ),
              ),
            ),
            Button(h, {
              disabled: actionBusy,
              onPress: Message.PressedReadConfig({
                chooseFile: model.config.customFile,
                operation: "install",
              }),
            })
              .attr("aria-busy", working === "reading" ? "true" : "false")
              .children(
                working === "reading" ? m(msg("Preparing changes…")) : m(msg("Review changes")),
              ),
          ),
    error !== null ? text("text-destructive", error.message).attr("role", "alert") : null,
    state.shortcutActionRegistered === false && state.shortcutMessage
      ? text(
          muted,
          state.shortcutPending
            ? m(msg("Connecting to your desktop…"))
            : m(msg("Restart T3 Code to finish connecting your shortcut.")),
        ).attr("role", "status")
      : null,
    h.details.class("text-xs text-muted-foreground").children(
      h.summary.class("cursor-pointer").children(m(msg("Advanced"))),
      h.div.class("mt-3 space-y-3").children(
        error?.detail || result?.warning
          ? h.div
              .class("space-y-1")
              .children(
                text("font-medium text-foreground", m(msg("Troubleshooting"))),
                text("break-words", error?.detail ?? result?.warning ?? ""),
              )
          : null,
        h.div
          .class("space-y-1")
          .children(
            text("font-medium text-foreground", m(msg("Settings file"))),
            text(
              "break-all font-mono",
              preview?.path ??
                state.shortcutConfigPath ??
                (niri ? "~/.config/niri/config.kdl" : "~/.config/hypr/hyprland.conf"),
            ),
            niri ? text("", m(msg("T3 Code also reads any files included by this file."))) : null,
            preview !== null && preview.resolvedPath !== preview.path
              ? text(
                  "break-all",
                  m(msg`Linked to ${{ path: preview.resolvedPath }}. The link will be kept.`),
                )
              : null,
          ),
        h.div.class("flex flex-wrap gap-2").children(
          Button(h, {
            size: "sm",
            variant: "outline",
            disabled: actionBusy,
            onPress: Message.PressedReadConfig({ chooseFile: true, operation: "install" }),
          }).children(m(msg("Choose a different file…"))),
          Button(h, {
            size: "sm",
            variant: "ghost",
            disabled: actionBusy,
            onPress: Message.PressedReadConfig({
              chooseFile: model.config.customFile,
              operation: "remove",
            }),
          }).children(m(msg("Remove shortcut…"))),
          result !== null
            ? Button(h, {
                size: "sm",
                variant: "outline",
                disabled: actionBusy,
                onPress: Message.PressedReadConfig({
                  chooseFile: model.config.customFile,
                  operation: "install",
                }),
              }).children(m(msg("Review changes")))
            : null,
        ),
        text(
          "",
          niri
            ? m(
                msg(
                  "Use your desktop's shortcut settings file. A custom --config or NIRI_CONFIG can change its location.",
                ),
              )
            : m(
                msg(
                  "Use your desktop's shortcut settings file. On Omarchy, use your own bindings file, not its defaults.",
                ),
              ),
        ),
        result?.backupPath
          ? text("break-all", m(msg`Backup: ${{ path: result.backupPath }}`))
          : null,
        text("font-medium text-foreground", m(msg("Manual setup"))),
        text(
          "",
          niri
            ? m(
                msg`Paste this inside ${{ block: "binds { … }" }} in your Niri config, then save. Change the keys if needed.`,
              )
            : m(
                msg(
                  "Add this binding to your Hyprland config, then save. Change the keys if needed.",
                ),
              ),
        ),
        h.pre
          .class("max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-muted/50 p-3")
          .children(state.shortcutBinding ?? ""),
        Button(h, {
          size: "sm",
          variant: "outline",
          disabled: actionBusy || !state.shortcutBinding,
          onPress: Message.PressedCopyBinding(),
        }).children(m(msg("Copy shortcut"))),
        text(
          "",
          m(
            msg`Turn capture off in T3 Code to stop it. Remove the shortcut from ${{ desktop }} to free up the keys.`,
          ),
        ),
        state.shortcutActionRegistered === false && state.shortcutMessage
          ? text("", state.shortcutMessage).attr("role", "status")
          : null,
        Button(h, {
          size: "sm",
          variant: "outline",
          disabled: actionBusy || state.shortcutActionRegistered === false,
          onPress: Message.PressedCloseSetup({ completed: true }),
        }).children(m(msg("I've added the shortcut"))),
      ),
    ),
  );
}
