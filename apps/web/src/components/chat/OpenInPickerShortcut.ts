import {
  buildRemoteOpenUrl,
  type EditorId,
  type EnvironmentId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { usePaneCommands } from "../../layout/paneCommands";

import { usePreferredEditor } from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import { m } from "../../i18n/messages";
import { announce } from "../../lib/announce";
import { openRemoteEditorUrl, useRemoteCapableEditors, useRemoteOpenState } from "../../remoteOpen";
import { registerCommands } from "../../shortcuts/dispatcher";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";

/** Marks an OpenInPicker's primary button as the target of `editor.openFavorite`. */
export const OPEN_FAVORITE_EDITOR_ATTRIBUTE = "data-open-favorite-editor";

/**
 * `editor.openFavorite` presses the marked OpenInPicker primary button, so the shortcut opens
 * exactly what the button on screen would. A missing or disabled button leaves the chord to the
 * bubble-phase fallback below. Capture phase, so a focused terminal does not swallow the chord.
 */
export function registerOpenFavoriteEditorCommand(): () => void {
  return registerCommands(
    {
      "editor.openFavorite": (event) => {
        if (event.repeat) return false;
        const button = [
          ...document.querySelectorAll<HTMLButtonElement>(`[${OPEN_FAVORITE_EDITOR_ATTRIBUTE}]`),
        ].at(-1);
        if (button === undefined || button.disabled) return false;
        event.preventDefault();
        button.click();
      },
    },
    { capture: true },
  );
}

export function useOpenFavoriteEditorShortcut({
  enabled,
  environmentId,
  keybindings,
  availableEditors,
  openInCwd,
}: {
  enabled: boolean;
  environmentId: EnvironmentId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInCwd: string | null;
}) {
  const openInEditorMutation = useAtomCommand(shellEnvironment.openInEditor, "open in editor");
  const remote = useRemoteOpenState(environmentId);
  const remoteCapableEditors = useRemoteCapableEditors();
  // Matches the picker: remote editors run on the viewing machine.
  const [preferredEditor] = usePreferredEditor(
    remote.mode === "local-exec" ? availableEditors : remoteCapableEditors,
  );
  usePaneCommands(
    {
      "editor.openFavorite": (event) => {
        if (event.repeat || !openInCwd || !preferredEditor) return false;
        event.preventDefault();
        const label = editorLabelForPlatform(preferredEditor, navigator.platform);
        if (remote.mode === "remote-links") {
          const url = buildRemoteOpenUrl({
            editor: preferredEditor,
            ...remote.host,
            absolutePath: openInCwd,
          });
          if (url === undefined) return;
          void openRemoteEditorUrl(url).then((opened) => {
            if (opened) announce(m(msg`Opened in ${{ editor: label }}`));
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
      },
    },
    {
      enabled:
        enabled &&
        remote.mode !== "remote-unavailable" &&
        Boolean(openInCwd) &&
        preferredEditor !== null,
      thread: true,
      keybindings,
    },
  );
}
