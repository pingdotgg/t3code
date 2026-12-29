import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { remoteLaunchKindForEditor, type EditorId } from "@t3tools/contracts/editor";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { useMessages, msg } from "gt-react";
import { useEffect } from "react";

import { usePreferredEditor } from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import { isOpenFavoriteEditorShortcut } from "../../keybindings";

import { announce } from "../../lib/announce";
import { useOwnerWindow } from "../../lib/ownerWindow";
import {
  openRemoteEditorTarget,
  useRemoteCapableEditors,
  useRemoteOpenState,
} from "../../remoteOpen";
import { registerCommands } from "../../shortcuts/dispatcher";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

/** Marks an OpenInPicker's primary button as the target of `editor.openFavorite`. */
export const OPEN_FAVORITE_EDITOR_ATTRIBUTE = "data-open-favorite-editor";

/**
 * `editor.openFavorite` presses the marked OpenInPicker primary button, so the shortcut opens
 * exactly what the button on screen would. A missing or disabled button leaves the chord to the
 * bubble-phase fallback below. Capture phase, so a focused terminal does not swallow the chord.
 */
export function registerOpenFavoriteEditorCommand(view: Window = window): () => void {
  return registerCommands(
    {
      "editor.openFavorite": (event) => {
        if (event.repeat) return false;
        const button = [
          ...view.document.querySelectorAll<HTMLButtonElement>(
            `[${OPEN_FAVORITE_EDITOR_ATTRIBUTE}]`,
          ),
        ].at(-1);
        if (button === undefined || button.disabled) return false;
        event.preventDefault();
        button.click();
      },
    },
    { view, capture: true },
  );
}

export function useOpenFavoriteEditorShortcut({
  enabled,
  environmentId,
  keybindings,
  availableEditors,
  openInCwd,
  openInCwdIsFile = false,
}: {
  enabled: boolean;
  environmentId: EnvironmentId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInCwd: string | null;
  openInCwdIsFile?: boolean;
}) {
  const m = useMessages();
  const openInEditorMutation = useAtomCommand(shellEnvironment.openInEditor, "open in editor");
  const remote = useRemoteOpenState(environmentId);
  const remoteCapableEditors = useRemoteCapableEditors();
  // Matches the picker: remote editors run on the viewing machine.
  const [preferredEditor] = usePreferredEditor(
    remote.mode === "local-exec" ? availableEditors : remoteCapableEditors,
  );
  // Each chat opens its own checkout, so it hears the chord in the window that shows it only.
  const view = useOwnerWindow();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a window keydown listener for the open-in-editor shortcut while enabled
  useEffect(() => {
    if (!enabled || remote.mode === "remote-unavailable") return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (
        event.repeat ||
        event.defaultPrevented ||
        !isOpenFavoriteEditorShortcut(event, keybindings)
      )
        return;
      if (!openInCwd || !preferredEditor) return;

      event.preventDefault();
      const label = editorLabelForPlatform(preferredEditor, navigator.platform, m);
      if (remote.mode === "remote-links") {
        const launchKind = remoteLaunchKindForEditor(preferredEditor);
        if (launchKind === undefined) return;
        void openRemoteEditorTarget({
          editor: preferredEditor,
          host: remote.host,
          absolutePath: openInCwd,
          isFile: openInCwdIsFile,
        }).then((opened) => {
          if (opened) {
            announce(m(msg`Opened in ${{ editor: label }}`));
            return;
          }
          if (launchKind === "desktop") {
            toastManager.add({
              type: "error",
              title: m(msg`Could not open in ${{ editor: label }}`),
              description: openInCwd,
            });
          }
        });
        return;
      }
      void openInEditorMutation({
        environmentId,
        input: {
          cwd: openInCwd,
          editor: preferredEditor,
          position: {},
        },
      }).then((result) => {
        if (result._tag === "Success") announce(m(msg`Opened in ${{ editor: label }}`));
      });
    };
    view.addEventListener("keydown", handler);
    return () => view.removeEventListener("keydown", handler);
  }, [
    m,
    view,
    enabled,
    environmentId,
    keybindings,
    openInCwd,
    openInCwdIsFile,
    openInEditorMutation,
    preferredEditor,
    remote,
  ]);
}
