import { connectSurfaceMediaStream } from "@t3tools/client-runtime/surface/surfaceMediaStream";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { externalBrowserStreamId } from "@t3tools/contracts/externalBrowser";
import type { SurfaceMediaStatus } from "@t3tools/contracts/surface";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import {
  buildSurfaceMediaStreamUrl,
  clearSurfaceAuthRetryTimer,
  createSurfaceAuthRetryState,
  drawSurfaceFrameToCanvas,
  scheduleSurfaceAuthRefresh,
  useDocumentVisible,
  useSurfaceMediaAccess,
} from "~/state/surfaceMedia";

import { useExternalBrowserThread } from "./ExternalBrowserApprovals";

type LiveState = SurfaceMediaStatus["state"] | "connecting";

function LiveViewport({
  environmentId,
  streamId,
  browser,
  visible,
}: {
  readonly environmentId: EnvironmentId;
  readonly streamId: string;
  readonly browser: string;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const docVisible = useDocumentVisible();
  const mediaAccess = useSurfaceMediaAccess(environmentId, { retry: visible });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const authRetryRef = useRef(createSurfaceAuthRetryState());
  const [live, setLive] = useState<LiveState>("connecting");

  // The browser captures the tab only while this stream is open, so it is open only while seen.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the binary surface-media stream of the tab open while the panel shows it
  useEffect(() => {
    if (!visible || !docVisible || !mediaAccess) return;
    const retry = authRetryRef.current;
    const disconnect = connectSurfaceMediaStream(
      buildSurfaceMediaStreamUrl(mediaAccess, streamId),
      {
        onFrame: (frame) => {
          retry.count = 0;
          if (drawSurfaceFrameToCanvas(canvasRef.current, ctxRef, frame)) setLive("live");
        },
        onStatus: (status) => setLive(status.state),
        onEnd: () => setLive("connecting"),
        onError: () => setLive("unavailable"),
        onUnauthorized: () => scheduleSurfaceAuthRefresh(retry, environmentId),
      },
      { credentials: mediaAccess.credentials ? "include" : "omit" },
    );
    return () => {
      clearSurfaceAuthRetryTimer(retry);
      disconnect();
      setLive("connecting");
    };
  }, [docVisible, environmentId, mediaAccess, streamId, visible]);

  const note =
    live === "live"
      ? null
      : live === "paused"
        ? gt`Waiting for you in ${{ browser }}.`
        : live === "occluded"
          ? gt`The agent's tab is behind another tab in ${{ browser }}. Bring it to the front to watch it here.`
          : live === "unavailable"
            ? gt`${{ browser }} cannot show the agent's tab right now.`
            : gt`Waiting for ${{ browser }} to show the agent's tab…`;

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/30 p-2">
      <canvas
        ref={canvasRef}
        aria-label={gt`Live view of the agent's tab in ${{ browser }}`}
        className={
          live === "live" ? "block max-h-full max-w-full rounded-md border border-border" : "hidden"
        }
      />
      {note === null ? null : (
        <p className="max-w-sm text-center text-sm text-muted-foreground">{note}</p>
      )}
    </div>
  );
}

/**
 * What the agent's tab in the user's own browser shows, for watching only: nothing typed or
 * clicked here reaches the tab.
 */
export function ExternalBrowserLiveView({
  threadRef,
  visible,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const { state } = useExternalBrowserThread(threadRef);
  const tab = state.tabs.find((candidate) => candidate.active) ?? state.tabs.at(-1);
  if (state.host === null || tab === undefined) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center">
        <p className="max-w-sm text-sm text-muted-foreground">
          {state.host === null
            ? gt`Open the browser this thread uses to watch the agent's tab here.`
            : gt`The agent has no tab open in ${{ browser: state.host.label }}.`}
        </p>
      </div>
    );
  }
  const streamId = externalBrowserStreamId(state.host.clientId, tab.tabId);
  return (
    <LiveViewport
      key={streamId}
      environmentId={threadRef.environmentId}
      streamId={streamId}
      browser={state.host.label}
      visible={visible}
    />
  );
}
