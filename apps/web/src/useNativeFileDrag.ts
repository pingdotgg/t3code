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
import { toastManager } from "./components/ui/toast";

export function useNativeFileDrag(
  environmentId: EnvironmentId | null | undefined,
  resolvePath: () => string | Promise<string>,
  options?: { readonly mayEndInPosition?: boolean },
) {
  const m = useMessages();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const canOperate = useEnvironmentScope(environmentId ?? null, AuthOrchestrationOperateScope);
  const enabled =
    typeof window.desktopBridge?.startFileDrag === "function" &&
    (isMacPlatform(navigator.platform) || isWindowsPlatform(navigator.platform)) &&
    environmentId != null &&
    environmentId === hostEnvironmentId &&
    canOperate;
  return {
    draggable: enabled || undefined,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      if (!enabled) return;
      // Electron replaces the HTML drag with a native file drag.
      event.preventDefault();
      event.stopPropagation();
      const view = event.currentTarget.ownerDocument.defaultView ?? window;
      let released = false;
      const markReleased = () => {
        released = true;
      };
      view.addEventListener("pointerup", markReleased, { once: true });
      view.addEventListener("pointercancel", markReleased, { once: true });
      void (async () => {
        const path = await resolvePath();
        if (released) return;
        let started = await window.desktopBridge?.startFileDrag({ environmentId, path });
        if (!started && options?.mayEndInPosition) {
          // `@file.ts:12` can name a line or a file, so the position goes only when no such file exists.
          const filePath = splitFilePathPosition(path).path;
          if (released) return;
          if (filePath !== path) {
            started = await window.desktopBridge?.startFileDrag({ environmentId, path: filePath });
          }
        }
        if (!started) throw new Error(m(msg("The file is unavailable on this computer.")));
      })()
        .catch((error: unknown) => {
          if (released) return;
          toastManager.add({
            type: "error",
            title: m(msg("Unable to drag file")),
            description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
          });
        })
        .finally(() => {
          view.removeEventListener("pointerup", markReleased);
          view.removeEventListener("pointercancel", markReleased);
        });
    },
  };
}
