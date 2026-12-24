import { useAtomValue } from "@effect/atom-react";
import type { DeviceScreenSize } from "@t3tools/client-runtime/device/stream";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { PreviewStreamViewport } from "@t3tools/client-runtime/preview/server-browser-stream";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { FILL_PREVIEW_VIEWPORT } from "@t3tools/contracts/preview";
import * as Atom from "effect/reactivity/Atom";
import { create } from "zustand";

import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import { rendersServerTabNatively } from "~/browser/previewRuntime";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { useBrowserLayoutZoomFactor } from "~/browser/useBrowserLayoutZoomFactor";
import {
  type PreviewMiniPlayerSource,
  type PreviewMiniPlayerState,
  browserMiniPlayerSource,
  previewMiniPlayerSourceKey,
  previewMiniPlayerSourceThreadRef,
} from "~/previewMiniPlayerStore";
import { useThreadPreviewState } from "~/previewStateStore";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import type { ChatCanvasPreview } from "../chat/chatCanvasLayout";
import { deviceScreenKey, deviceStreamScreenAtom } from "../device/deviceStreamScreen";
import {
  type PreviewMiniPlayerSourceSize,
  resolveDeviceMiniPlayerSourceSize,
  resolvePreviewMiniPlayerSourceSize,
} from "./previewMiniPlayerLayout";

// What the stream reports about its source. It lives outside the player so the
// chat canvas lays out the frame from the same source size the player uses. Keyed,
// since a popped-out thread renders a player beside the main window's; a player
// removes its entry when it unmounts.
interface StreamedSource {
  readonly viewport: PreviewStreamViewport | null;
  readonly barHeight: number;
}
const useStreamedSources = create<Readonly<Record<string, StreamedSource>>>(() => ({}));

// The source size a resize in progress lays the frame out from, so a source that changes shape
// under a held handle cannot resize the player by itself. One slot: one handle is held at a time.
export const useHeldSourceSize = create<{
  readonly key: string;
  readonly source: PreviewMiniPlayerSourceSize;
} | null>(() => null);

export const reportStreamedSource = (key: string, report: Partial<StreamedSource>) =>
  useStreamedSources.setState((state) => {
    const current = state[key];
    const next = { viewport: null, barHeight: 0, ...current, ...report };
    return current?.barHeight === next.barHeight &&
      current.viewport?.width === next.viewport?.width &&
      current.viewport?.height === next.viewport?.height
      ? state
      : { ...state, [key]: next };
  }, true);

export const forgetStreamedSource = (key: string) =>
  useStreamedSources.setState(({ [key]: _, ...rest }) => rest, true);

const NO_DEVICE_SCREEN_ATOM = Atom.make<DeviceScreenSize | null>(null).pipe(
  Atom.withLabel("device-stream-screen:none"),
);

export const streamedSourceKey = (threadRef: ScopedThreadRef, sourceKey: string) =>
  `${scopedThreadKey(threadRef)}\u0000${sourceKey}`;

// The mini player's device stream view, named so the canvas can read the
// screen size that view reports. Not per thread: only the active thread's player
// mounts, so switching threads that float the same device keeps its stream.
export const miniPlayerDeviceViewId = (
  threadRef: ScopedThreadRef,
  source: Extract<PreviewMiniPlayerSource, { kind: "device" }>,
) =>
  `preview-mini-player\u0000${deviceScreenKey(threadRef.environmentId, source.hostId, source.deviceId)}`;

export function useBrowserMiniPlayerSource(
  threadRef: ScopedThreadRef | null,
  tabId: string | null,
) {
  const previewState = useThreadPreviewState(threadRef);
  const snapshot = tabId === null ? null : (previewState.sessions[tabId] ?? null);
  const runtimeTabId =
    threadRef && tabId !== null
      ? previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId)
      : null;
  const desktopOverlay = tabId === null ? null : (previewState.desktopByTabId[tabId] ?? null);
  const layoutZoomFactor = useBrowserLayoutZoomFactor(desktopOverlay?.zoomFactor ?? 1);
  const fittedSourceContent = useBrowserSurfaceStore((state) =>
    runtimeTabId === null ? null : (state.byTabId[runtimeTabId]?.fittedSourceContent ?? null),
  );
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const serverTab =
    threadRef !== null &&
    snapshot?.runtime === "server" &&
    !rendersServerTabNatively(threadRef.environmentId, primaryEnvironmentId, snapshot);
  const streamed = useStreamedSources((state) =>
    threadRef && tabId !== null
      ? state[
          streamedSourceKey(threadRef, previewMiniPlayerSourceKey(browserMiniPlayerSource(tabId)))
        ]
      : undefined,
  );
  const sourceSize: PreviewMiniPlayerSourceSize = {
    ...((serverTab ? streamed?.viewport : null) ??
      resolvePreviewMiniPlayerSourceSize(
        snapshot?.viewport ?? FILL_PREVIEW_VIEWPORT,
        fittedSourceContent,
        layoutZoomFactor,
      )),
    barHeight: serverTab ? (streamed?.barHeight ?? 0) : 0,
  };
  return { serverEpoch: previewState.serverEpoch, snapshot, desktopOverlay, serverTab, sourceSize };
}

/** The mini player as the chat canvas lays it out; null when no player renders. */
export function useThreadPreviewCanvasSource(
  threadRef: ScopedThreadRef | null,
  miniPlayer: PreviewMiniPlayerState | null,
): ChatCanvasPreview | null {
  const source = miniPlayer?.source ?? null;
  const browser = useBrowserMiniPlayerSource(
    threadRef && source?.kind === "browser"
      ? previewMiniPlayerSourceThreadRef(threadRef, source)
      : null,
    source?.kind === "browser" ? source.tabId : null,
  );
  const sourceKey = source ? previewMiniPlayerSourceKey(source) : null;
  const screen = useAtomValue(
    threadRef && source?.kind === "device"
      ? deviceStreamScreenAtom(miniPlayerDeviceViewId(threadRef, source))
      : NO_DEVICE_SCREEN_ATOM,
  );
  const heldSource = useHeldSourceSize((state) =>
    threadRef && sourceKey !== null && state?.key === streamedSourceKey(threadRef, sourceKey)
      ? state.source
      : null,
  );
  if (!miniPlayer || !source || sourceKey === null) return null;
  if (source.kind === "browser" && !browser.snapshot) return null;
  return {
    key: sourceKey,
    width: miniPlayer.width,
    position: miniPlayer.position,
    source:
      heldSource ??
      (source.kind === "browser"
        ? browser.sourceSize
        : resolveDeviceMiniPlayerSourceSize(source.platform, screen)),
  };
}
