import { connectSurfaceMediaStream } from "@t3tools/client-runtime/surface/surfaceMediaStream";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SurfaceMediaConfig, SurfaceMediaStatus } from "@t3tools/contracts/surface";
import { type RefObject, useEffect, useRef, useState } from "react";

import {
  buildSurfaceMediaStreamUrl,
  clearSurfaceAuthRetryTimer,
  createSurfaceAuthRetryState,
  drawSurfaceFrameToCanvas,
  scheduleSurfaceAuthRefresh,
  useDocumentVisible,
  useSurfaceMediaAccess,
} from "~/state/surfaceMedia";

export const COMPUTER_STREAM_ID = "computer:local";

const sameMediaStatus = (a: SurfaceMediaStatus | null, b: SurfaceMediaStatus): boolean =>
  a !== null &&
  a.state === b.state &&
  a.detail === b.detail &&
  a.activeApp === b.activeApp &&
  a.activeWindowTitle === b.activeWindowTitle;

/**
 * Draws the computer's binary surface-media stream into `canvasRef` while `active` and the
 * document is visible; the stream is closed otherwise.
 */
export function useComputerMediaStream(
  environmentId: EnvironmentId,
  canvasRef: RefObject<HTMLCanvasElement | null>,
  active: boolean,
) {
  const mediaAccess = useSurfaceMediaAccess(environmentId, { retry: active });
  const docVisible = useDocumentVisible();
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const lastFrameEnvRef = useRef<EnvironmentId | null>(null);
  const authRetryRef = useRef(createSurfaceAuthRetryState());
  const [configEntry, setConfigEntry] = useState<{
    readonly envId: EnvironmentId;
    readonly value: SurfaceMediaConfig;
  } | null>(null);
  const [statusEntry, setStatusEntry] = useState<{
    readonly envId: EnvironmentId;
    readonly value: SurfaceMediaStatus;
  } | null>(null);
  const [frameEnvId, setFrameEnvId] = useState<EnvironmentId | null>(null);
  const streaming = active && docVisible && mediaAccess !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the browser fetch stream and canvas sink with visibility, active target, and auth access.
  useEffect(() => {
    if (!streaming || !mediaAccess) return;
    const retry = authRetryRef.current;
    if (retry.key !== environmentId) {
      retry.key = environmentId;
      retry.count = 0;
    }
    const dropFrame = () => {
      if (lastFrameEnvRef.current === environmentId) lastFrameEnvRef.current = null;
      setFrameEnvId((prev) => (prev === environmentId ? null : prev));
    };
    const disconnect = connectSurfaceMediaStream(
      buildSurfaceMediaStreamUrl(mediaAccess, COMPUTER_STREAM_ID),
      {
        onConfig: (config) => {
          retry.count = 0;
          setConfigEntry({ envId: environmentId, value: config });
        },
        onFrame: (frame) => {
          retry.count = 0;
          if (
            drawSurfaceFrameToCanvas(canvasRef.current, ctxRef, frame) &&
            lastFrameEnvRef.current !== environmentId
          ) {
            lastFrameEnvRef.current = environmentId;
            setFrameEnvId(environmentId);
          }
        },
        onStatus: (status) => {
          setStatusEntry((prev) =>
            prev?.envId === environmentId && sameMediaStatus(prev.value, status)
              ? prev
              : { envId: environmentId, value: status },
          );
        },
        onEnd: (detail) => {
          dropFrame();
          setStatusEntry({ envId: environmentId, value: { state: "unavailable", detail } });
        },
        onUnauthorized: () => scheduleSurfaceAuthRefresh(retry, environmentId),
        onError: (err) => {
          dropFrame();
          setStatusEntry({
            envId: environmentId,
            value: { state: "unavailable", detail: err.message },
          });
        },
      },
      { credentials: mediaAccess.credentials ? "include" : "omit" },
    );
    return () => {
      clearSurfaceAuthRetryTimer(retry);
      disconnect();
      dropFrame();
    };
  }, [canvasRef, environmentId, mediaAccess, streaming]);

  return {
    mediaAccess,
    docVisible,
    mediaConfig: configEntry?.envId === environmentId ? configEntry.value : null,
    mediaStatus: statusEntry?.envId === environmentId ? statusEntry.value : null,
    hasFrame: frameEnvId === environmentId,
  };
}
