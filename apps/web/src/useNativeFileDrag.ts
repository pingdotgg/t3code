import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { isMacPlatform, isWindowsPlatform } from "./lib/utils";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type DesktopBridge,
  type DesktopFileDownload,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useMessages, msg } from "gt-react";
import { useRef, type DragEvent } from "react";

import { useFileDownloadUrl } from "./assets/assetUrls";
import { formatBytes } from "./lib/formatBytes";
import { hostEnvironmentIdAtom } from "./state/primaryEnvironment";
import { useEnvironmentScope } from "./state/session";
import { toastManager } from "./components/ui/toast";

type Messages = ReturnType<typeof useMessages>;
type DraggedLink = { url: string; name: string; m: Messages };

/** The drag in flight. Its download starts at the drop, so only the main process sees it begin. */
let dragged: DraggedLink | null = null;
let listening = false;
const dropped = new Map<
  string,
  DraggedLink & { startedAt: number; toastId: string | null; closed: boolean }
>();

function showDroppedDownload(bridge: DesktopBridge, event: DesktopFileDownload) {
  const download =
    dropped.get(event.url) ??
    (dragged?.url === event.url
      ? { ...dragged, startedAt: Date.now(), toastId: null, closed: false }
      : null);
  if (!download) return;
  const { name, m } = download;
  const show = (
    type: "loading" | "success" | "error",
    title: string,
    description?: string,
    resume?: boolean,
  ) => {
    // An update keeps whatever it does not name, so every state names every part.
    const options = {
      type,
      title,
      description,
      timeout: type === "success" ? 4_000 : 0,
      actionProps: resume
        ? {
            children: m(msg("Resume")),
            onClick: () => void bridge.resumeFileDownload(event.url),
          }
        : undefined,
      data: { hideCopyButton: true },
    };
    if (download.toastId !== null && !download.closed) {
      toastManager.update(download.toastId, options);
      return;
    }
    const toastId = toastManager.add({
      ...options,
      // Updates to a closing toast are ignored, so the next state needs a new one.
      onClose: () => {
        if (download.toastId === toastId) download.closed = true;
      },
    });
    download.toastId = toastId;
    download.closed = false;
  };
  const stopped = event.state === "interrupted" || event.state === "cancelled";
  if (event.state === "completed" || (stopped && !event.canResume)) dropped.delete(event.url);
  else dropped.set(event.url, download);
  if (stopped) {
    show(
      "error",
      m(msg`Download of ${{ fileName: name }} stopped`),
      m(msg("The file where you dropped it is incomplete.")),
      event.canResume,
    );
  } else if (event.state === "completed") {
    if (download.toastId !== null && !download.closed) {
      show("success", m(msg`Downloaded ${{ fileName: name }}`));
    }
  } else if (
    // A small file is in place before a toast could be read, and a closed one stays closed.
    download.toastId === null ? Date.now() - download.startedAt >= 1_000 : !download.closed
  ) {
    show(
      "loading",
      m(msg`Downloading ${{ fileName: name }}`),
      event.totalBytes > 0
        ? `${formatBytes(event.receivedBytes)} / ${formatBytes(event.totalBytes)}`
        : formatBytes(event.receivedBytes),
    );
  }
}

/**
 * Drags a file out of the desktop app as a real file. A file on this computer is dragged in
 * place; one in another environment is dragged as a download, which needs `cwd`.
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
  // Download drags are proven on macOS only so far.
  const downloadUrl = useFileDownloadUrl(onHost || !mac ? null : draggableEnvironmentId);
  const remote = downloadUrl !== null && cwd != null && cwd !== "" ? { downloadUrl, cwd } : null;
  const enabled = draggableEnvironmentId !== null && (onHost ? canOperate : remote !== null);
  const download = useRef<{ name: string; url: string } | { error: unknown } | null>(null);
  const fail = (error: unknown) =>
    toastManager.add({
      type: "error",
      title: m(msg("Unable to drag file")),
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    });
  return {
    draggable: enabled || undefined,
    // A drag has to name its download the moment it starts, so the link is minted on hover.
    onPointerEnter:
      enabled && remote
        ? () =>
            void (async () => {
              const { path } = splitFilePathPosition(await resolvePath());
              // The format is `type:name:url`, so a colon would end the name early.
              const name = (path.split(/[\\/]/).at(-1) || path).replaceAll(":", "_");
              return { name, url: await remote.downloadUrl(remote.cwd, path) };
            })().then(
              (link) => (download.current = link),
              (error: unknown) => (download.current = { error }),
            )
        : undefined,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      if (!enabled || !bridge) return;
      event.stopPropagation();
      if (remote) {
        const link = download.current;
        if (link === null || "error" in link) {
          event.preventDefault();
          // The press left a caret that the rest of this gesture would stretch into a selection,
          // and the next drag would then carry that text instead of the file.
          event.currentTarget.ownerDocument.getSelection()?.removeAllRanges();
          fail(link?.error ?? new Error(m(msg("The file is not ready to drag yet. Try again."))));
          return;
        }
        // Chromium gives the drop target a promised file and downloads into it after the drop,
        // so the pointer is never held waiting on the network.
        event.dataTransfer.setData(
          "DownloadURL",
          `application/octet-stream:${link.name}:${link.url}`,
        );
        dragged = { ...link, m };
        if (!listening && typeof bridge.onFileDownload === "function") {
          listening = true;
          bridge.onFileDownload((download) => showDroppedDownload(bridge, download));
        }
        return;
      }
      // Electron replaces the HTML drag with a native file drag.
      event.preventDefault();
      let released = false;
      // A pop-out's pointer events go to its own window, not the main one.
      const view = event.currentTarget.ownerDocument.defaultView ?? window;
      view.addEventListener("pointerup", () => (released = true), { once: true });
      void (async () => {
        const { path } = splitFilePathPosition(await resolvePath());
        if (released) return;
        const started = await bridge.startFileDrag({ environmentId: draggableEnvironmentId, path });
        if (!started) throw new Error(m(msg("The file is unavailable on this computer.")));
      })().catch((error: unknown) => {
        if (!released) fail(error);
      });
    },
  };
}
