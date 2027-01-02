// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { isMacPlatform, isWindowsPlatform } from "./lib/utils";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages, msg } from "gt-react";
import type { DragEvent } from "react";

import { hostEnvironmentIdAtom } from "./state/primaryEnvironment";
import { useEnvironmentScope } from "./state/session";
import {
  followPointerFileDrag,
  referenceDragProps,
  rememberDraggedFile,
} from "./components/chat/referenceDrag";
import { toastManager } from "./components/ui/toast";

/**
 * Drags a file as the app's own chip while the pointer is in the window, and as the real file from
 * where it leaves, so it can be dropped in Finder or another app.
 */
export function useNativeFileDrag(
  environmentId: EnvironmentId | null | undefined,
  resolvePath: () => string | Promise<string>,
  shownPath: string,
  options?: {
    /** Off in the composer itself, whose message already names the file. */
    readonly droppable?: boolean;
    readonly mayEndInPosition?: boolean;
  },
) {
  const droppable = options?.droppable ?? true;
  const m = useMessages();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const canOperate = useEnvironmentScope(environmentId ?? null, AuthOrchestrationOperateScope);
  const enabled =
    typeof window.desktopBridge?.startFileDrag === "function" &&
    (isMacPlatform(navigator.platform) || isWindowsPlatform(navigator.platform)) &&
    environmentId != null &&
    environmentId === hostEnvironmentId &&
    canOperate;

  const startNativeDrag = (environmentId: EnvironmentId, view: Window) => {
    const listening = new AbortController();
    const release = () => listening.abort();
    view.addEventListener("pointerup", release, { signal: listening.signal });
    view.addEventListener("pointercancel", release, { signal: listening.signal });
    void (async () => {
      const startDrag = async (targetPath: string) => {
        // On some platforms startDrag returns only once the system drag has already ended.
        const forget = droppable ? rememberDraggedFile(environmentId, targetPath) : undefined;
        const started = await window.desktopBridge
          ?.startFileDrag({ environmentId, path: targetPath })
          .catch((error: unknown) => {
            forget?.();
            throw error;
          });
        if (!started) forget?.();
        return started;
      };
      const path = await resolvePath();
      if (listening.signal.aborted) return;
      let started = await startDrag(path);
      if (!started && options?.mayEndInPosition) {
        // `@file.ts:12` can name a line or a file, so the position goes only when no such file exists.
        const filePath = splitFilePathPosition(path).path;
        if (listening.signal.aborted) return;
        if (filePath !== path) {
          started = await startDrag(filePath);
        }
      }
      if (!started) {
        throw new Error(m(msg("The file is unavailable on this computer.")));
      }
    })()
      .catch((error: unknown) => {
        if (listening.signal.aborted) return;
        toastManager.add({
          type: "error",
          title: m(msg("Unable to drag file")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        });
      })
      .finally(release);
  };

  return {
    draggable: enabled || undefined,
    ...(droppable
      ? referenceDragProps({ type: "file", environmentId: environmentId ?? null, path: shownPath })
      : {}),
    onDragStart: (event: DragEvent<HTMLElement>) => {
      if (!enabled) return;
      // The pointer carries the chip, since a drag the browser runs cannot turn into the real file.
      event.preventDefault();
      event.stopPropagation();
      const view = event.currentTarget.ownerDocument.defaultView ?? window;
      followPointerFileDrag(
        event.nativeEvent,
        { type: "file", environmentId, path: shownPath },
        droppable,
        () => startNativeDrag(environmentId, view),
      );
    },
  };
}
