import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { isMacPlatform, isWindowsPlatform } from "./lib/utils";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useMessages, msg } from "gt-react";
import type { DragEvent } from "react";

import { hostEnvironmentIdAtom } from "./state/primaryEnvironment";
import { useEnvironmentScope } from "./state/session";
import { toastManager } from "./components/ui/toast";

/** Starts a drag of real files on this computer; null where the desktop app cannot. */
export function useStartNativeFileDrag(environmentId: EnvironmentId | null | undefined) {
  const m = useMessages();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const canOperate = useEnvironmentScope(environmentId ?? null, AuthOrchestrationOperateScope);
  const enabled =
    typeof window.desktopBridge?.startFileDrag === "function" &&
    (isMacPlatform(navigator.platform) || isWindowsPlatform(navigator.platform)) &&
    environmentId != null &&
    environmentId === hostEnvironmentId &&
    canOperate;
  if (!enabled) return null;
  return (
    event: DragEvent<HTMLElement>,
    resolvePaths: () => readonly string[] | Promise<readonly string[]>,
  ) => {
    // Electron replaces the HTML drag with a native file drag.
    event.preventDefault();
    event.stopPropagation();
    let released = false;
    const view = event.currentTarget.ownerDocument.defaultView ?? window;
    view.addEventListener("pointerup", () => (released = true), { once: true });
    void (async () => {
      const paths = await resolvePaths();
      if (released) return;
      const started = await window.desktopBridge?.startFileDrag({ environmentId, paths });
      if (!started) throw new Error(m(msg("The file is unavailable on this computer.")));
    })().catch((error: unknown) => {
      if (released) return;
      toastManager.add({
        type: "error",
        title: m(msg("Unable to drag file")),
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      });
    });
  };
}

export function useNativeFileDrag(
  environmentId: EnvironmentId | null | undefined,
  resolvePath: () => string | Promise<string>,
) {
  const startDrag = useStartNativeFileDrag(environmentId);
  return {
    draggable: startDrag !== null || undefined,
    onDragStart: (event: DragEvent<HTMLElement>) =>
      startDrag?.(event, async () => [splitFilePathPosition(await resolvePath()).path]),
  };
}
