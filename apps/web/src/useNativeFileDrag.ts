import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { isMacPlatform, isWindowsPlatform } from "./lib/utils";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useMessages, msg } from "gt-react";
import type { DragEvent } from "react";

import { useFileDownloadUrl } from "./assets/assetUrls";
import { hostEnvironmentIdAtom } from "./state/primaryEnvironment";
import { useEnvironmentScope } from "./state/session";
import { toastManager } from "./components/ui/toast";

/**
 * Drags a file out of the desktop app as a real file. A file on this computer is dragged in
 * place; one in another environment is fetched to this computer first, which needs `cwd`.
 */
export function useNativeFileDrag(
  environmentId: EnvironmentId | null | undefined,
  cwd: string | null | undefined,
  resolvePath: () => string | Promise<string>,
) {
  const m = useMessages();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const bridge = window.desktopBridge;
  // Every file chip calls this, so only an environment that can drag subscribes to its session.
  const mac = isMacPlatform(navigator.platform);
  const draggableEnvironmentId =
    typeof bridge?.startFileDrag === "function" && (mac || isWindowsPlatform(navigator.platform))
      ? (environmentId ?? null)
      : null;
  const onHost = draggableEnvironmentId === hostEnvironmentId;
  const canOperate = useEnvironmentScope(
    onHost ? draggableEnvironmentId : null,
    AuthOrchestrationOperateScope,
  );
  // Fetched drags are proven on macOS only so far.
  const downloadUrl = useFileDownloadUrl(onHost || !mac ? null : draggableEnvironmentId);
  const remote =
    downloadUrl !== null && cwd != null && cwd !== "" && bridge?.cancelFileDrag
      ? { downloadUrl, cwd, cancel: bridge.cancelFileDrag }
      : null;
  const enabled = draggableEnvironmentId !== null && (onHost ? canOperate : remote !== null);
  return {
    draggable: enabled || undefined,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      if (!enabled || !bridge) return;
      // Electron replaces the HTML drag with a native file drag.
      event.preventDefault();
      event.stopPropagation();
      const release = new AbortController();
      const settled = new AbortController();
      // A pop-out's pointer events go to its own window, not the main one.
      const view = event.currentTarget.ownerDocument.defaultView ?? window;
      view.addEventListener(
        "pointerup",
        () => {
          release.abort();
          void remote?.cancel();
        },
        { once: true, signal: settled.signal },
      );
      // The press left a caret; until the native drag takes the pointer, moving would extend it
      // into a text selection.
      view.getSelection()?.removeAllRanges();
      let waitingToast: ReturnType<typeof toastManager.add> | undefined;
      let started = false;
      // A fetch that outlasts a quick drag would otherwise look like nothing happened.
      const waiting =
        remote &&
        setTimeout(() => {
          // A slow path lookup can still be pending after the pointer is released.
          if (release.signal.aborted) return;
          waitingToast = toastManager.add({
            type: "loading",
            title: m(msg("Getting the file…")),
            description: m(msg("Keep holding until the file follows the pointer.")),
            timeout: 0,
          });
        }, 400);
      void (async () => {
        const { path } = splitFilePathPosition(await resolvePath());
        if (release.signal.aborted) return;
        const url = remote && (await remote.downloadUrl(remote.cwd, path, release.signal));
        if (release.signal.aborted) return;
        started = await bridge.startFileDrag(
          url === null
            ? { environmentId: draggableEnvironmentId, path }
            : { url, name: path.split(/[\\/]/).at(-1) || path },
        );
        if (started || release.signal.aborted) return;
        throw new Error(
          remote === null
            ? m(msg("The file is unavailable on this computer."))
            : m(msg("The file could not be fetched. Check the connection and try again.")),
        );
      })()
        .catch((error: unknown) => {
          if (release.signal.aborted) return;
          toastManager.add({
            type: "error",
            title: m(msg("Unable to drag file")),
            description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
          });
        })
        .finally(() => {
          settled.abort();
          if (waiting) clearTimeout(waiting);
          if (waitingToast === undefined) return;
          toastManager.close(waitingToast);
          if (started || !release.signal.aborted) return;
          toastManager.add({
            type: "info",
            title: m(msg("The file was not ready to drop")),
            description: m(msg("Drag it again and hold until the file follows the pointer.")),
          });
        });
    },
  };
}
