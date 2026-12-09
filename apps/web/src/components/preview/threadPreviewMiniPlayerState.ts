import { useAtomValue } from "@effect/atom-react";
import type { DeviceScreenSize } from "@t3tools/client-runtime/device/stream";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { create } from "zustand";

import { rendersServerTabNatively } from "~/browser/previewRuntime";
import {
  type PreviewMiniPlayerSize,
  type PreviewMiniPlayerSource,
  type PreviewMiniPlayerState,
  previewMiniPlayerSourceKey,
} from "~/previewMiniPlayerStore";
import { useThreadPreviewState } from "~/previewStateStore";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import type { ChatCanvasPreview } from "../chat/chatCanvasLayout";
import { deviceScreenKey, deviceStreamScreenAtom } from "../device/deviceStreamScreen";
import { resolveDeviceMiniPlayerSourceSize } from "./previewMiniPlayerLayout";

// Browser streams fit inside the design's 320 x 200 frame; device frames keep their screen ratio.
const BROWSER_MINI_PLAYER_FRAME_SIZE = { width: 320, height: 200 } as const;

// The source size a resize in progress lays the frame out from, so a source that changes shape
// under a held handle cannot resize the player by itself. Same single slot as above.
export const useHeldSourceSize = create<{
  readonly key: string;
  readonly source: PreviewMiniPlayerSize;
} | null>(() => null);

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
  const desktopOverlay = tabId === null ? null : (previewState.desktopByTabId[tabId] ?? null);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const serverTab =
    threadRef !== null &&
    snapshot?.runtime === "server" &&
    !rendersServerTabNatively(threadRef.environmentId, primaryEnvironmentId, snapshot);
  const sourceSize = BROWSER_MINI_PLAYER_FRAME_SIZE;
  return { serverEpoch: previewState.serverEpoch, snapshot, desktopOverlay, serverTab, sourceSize };
}

/** The mini player as the chat canvas lays it out; null when no player renders. */
export function useThreadPreviewCanvasSource(
  threadRef: ScopedThreadRef | null,
  miniPlayer: PreviewMiniPlayerState | null,
): ChatCanvasPreview | null {
  const source = miniPlayer?.source ?? null;
  const browser = useBrowserMiniPlayerSource(
    threadRef,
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
