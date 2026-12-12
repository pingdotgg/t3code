import { connectSurfaceMediaStream } from "@t3tools/client-runtime/surface/surfaceMediaStream";
import {
  AuthPreviewOperateScope,
  type EnvironmentId,
  type ExternalBrowserControlAction,
  type ExternalBrowserTabSummary,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useExternalBrowserMedia, useExternalBrowserSnapshot } from "~/state/externalBrowser";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import {
  buildSurfaceMediaStreamUrl,
  clearSurfaceAuthRetryTimer,
  createSurfaceAuthRetryState,
  drawSurfaceFrameToCanvas,
  scheduleSurfaceAuthRefresh,
  useDocumentVisible,
  useSurfaceMediaAccess,
} from "~/state/surfaceMedia";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { AgentCursorMark } from "./AgentBrowserCursor";

const SCREENCAST_RENEW_MS = 15_000;

function ExternalBrowserLiveViewport({
  environmentId,
  clientId,
  hostLabel,
  tab,
  docVisible,
  fullHeight,
}: {
  readonly environmentId: EnvironmentId;
  readonly clientId: string;
  readonly hostLabel: string;
  readonly tab: ExternalBrowserTabSummary;
  readonly docVisible: boolean;
  readonly fullHeight: boolean;
}) {
  const gt = useGT();
  const { pointersByTabId } = useExternalBrowserMedia(environmentId);
  const mediaAccess = useSurfaceMediaAccess(environmentId, { retry: docVisible });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const authRetryRef = useRef(createSurfaceAuthRetryState());
  const [binaryFrameStreamId, setBinaryFrameStreamId] = useState<string | null>(null);

  const streamId = `external-browser:${clientId}:${tab.tabId}`;
  const hasBinaryFrame = binaryFrameStreamId === streamId;

  // Stream live external browser frames exclusively over the dedicated binary `/api/surface-media/stream`
  // endpoint so continuous screenshots stay off the main `/ws` RPC socket.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the binary surface-media fetch stream with the active external browser tab.
  useEffect(() => {
    if (!docVisible || !mediaAccess) return;
    if (authRetryRef.current.key !== `${environmentId}:${streamId}`) {
      authRetryRef.current.key = `${environmentId}:${streamId}`;
      authRetryRef.current.count = 0;
    }
    const streamUrl = buildSurfaceMediaStreamUrl(mediaAccess, streamId);
    const disconnect = connectSurfaceMediaStream(
      streamUrl,
      {
        onFrame: (frame) => {
          authRetryRef.current.count = 0;
          if (drawSurfaceFrameToCanvas(canvasRef.current, ctxRef, frame)) {
            setBinaryFrameStreamId(streamId);
          }
        },
        onEnd: () => {
          setBinaryFrameStreamId((prev) => (prev === streamId ? null : prev));
        },
        onUnauthorized: () => scheduleSurfaceAuthRefresh(authRetryRef.current, environmentId),
      },
      { credentials: mediaAccess.credentials ? "include" : "omit" },
    );
    return () => {
      clearSurfaceAuthRetryTimer(authRetryRef.current);
      disconnect();
      setBinaryFrameStreamId((prev) => (prev === streamId ? null : prev));
    };
  }, [docVisible, environmentId, mediaAccess, streamId]);

  const activePointer = pointersByTabId[tab.tabId];
  const cursorLeftPct =
    activePointer && activePointer.viewportWidth > 0
      ? `${Math.max(0, Math.min(100, (activePointer.x / activePointer.viewportWidth) * 100))}%`
      : null;
  const cursorTopPct =
    activePointer && activePointer.viewportHeight > 0
      ? `${Math.max(0, Math.min(100, (activePointer.y / activePointer.viewportHeight) * 100))}%`
      : null;

  return (
    <div
      className={
        fullHeight
          ? "relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden rounded-lg border border-border/70 bg-black text-center"
          : "relative overflow-hidden rounded-lg border border-border/70 bg-black text-center"
      }
    >
      <div
        className={
          hasBinaryFrame
            ? fullHeight
              ? "relative inline-flex max-h-full max-w-full items-center justify-center"
              : "relative inline-block max-w-full align-top"
            : "hidden"
        }
      >
        <canvas
          ref={canvasRef}
          className={
            fullHeight ? "block max-h-full max-w-full object-contain" : "block max-h-80 max-w-full"
          }
        />
        {hasBinaryFrame && activePointer && cursorLeftPct !== null && cursorTopPct !== null ? (
          <AgentCursorMark
            phase={activePointer.phase}
            sequence={activePointer.sequence}
            left={cursorLeftPct}
            top={cursorTopPct}
            controller={tab.paused ? "human" : "agent"}
          />
        ) : null}
      </div>
      {!hasBinaryFrame ? (
        <div className="px-4 py-8 text-center text-xs text-muted-foreground">
          {gt`Waiting for live frame from ${{ hostLabel }}… (Keep the agent window unminimized to stream.)`}
        </div>
      ) : null}
      {hasBinaryFrame ? (
        <div className="border-t border-border/60 bg-background/85 px-2.5 py-1 text-left text-2xs text-muted-foreground">
          {activePointer?.targetLabel
            ? activePointer.phase === "click"
              ? gt`Clicked: ${{ target: activePointer.targetLabel }}`
              : gt`Looking at: ${{ target: activePointer.targetLabel }}`
            : gt`Read-only preview · Use Show window to interact in ${{ hostLabel }}`}
        </div>
      ) : null}
    </div>
  );
}

export function ExternalBrowserBanner({
  threadRef,
  fullHeight = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly fullHeight?: boolean;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const docVisible = useDocumentVisible();
  const snapshot = useExternalBrowserSnapshot(threadRef.environmentId);
  const bindThread = useAtomCommand(previewEnvironment.externalBrowserBindThread);
  const controlHost = useAtomCommand(previewEnvironment.externalBrowserControl);
  const setScreencast = useAtomCommand(previewEnvironment.externalBrowserSetScreencast);

  const [liveViewOpen, setLiveViewOpen] = useState(false);

  const binding = snapshot.threadBindings.find((item) => item.threadId === threadRef.threadId);
  const boundHost = binding
    ? snapshot.hosts.find((host) => host.clientId === binding.clientId)
    : undefined;
  const threadTabs = snapshot.hosts.flatMap((host) =>
    host.tabs.filter((tab) => tab.threadId === threadRef.threadId).map((tab) => ({ host, tab })),
  );
  const activeEntry =
    (boundHost ? threadTabs.find((entry) => entry.host.clientId === boundHost.clientId) : null) ??
    threadTabs[0] ??
    null;
  const handoffs = threadTabs.filter(({ tab }) => tab.handoffReason);

  const control = (entry: (typeof threadTabs)[number], action: ExternalBrowserControlAction) =>
    void controlHost({
      environmentId: threadRef.environmentId,
      input: { clientId: entry.host.clientId, tabId: entry.tab.tabId, action },
    });

  const screencastClientId = liveViewOpen && docVisible ? activeEntry?.host.clientId : undefined;
  const screencastTabId = liveViewOpen && docVisible ? activeEntry?.tab.tabId : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds an opt-in screencast lease on the external browser while the live view is open
  useEffect(() => {
    if (!screencastClientId || !screencastTabId) return;
    const send = (enabled: boolean) =>
      void setScreencast({
        environmentId: threadRef.environmentId,
        input: {
          clientId: screencastClientId,
          threadId: threadRef.threadId,
          tabId: screencastTabId,
          enabled,
        },
      });
    send(true);
    // The server and extension drop the screencast after a 30s lease unless it is renewed.
    const renew = setInterval(() => send(true), SCREENCAST_RENEW_MS);
    return () => {
      clearInterval(renew);
      send(false);
    };
  }, [
    screencastClientId,
    screencastTabId,
    setScreencast,
    threadRef.environmentId,
    threadRef.threadId,
  ]);

  if (snapshot.hosts.length === 0 && !binding) return null;

  return (
    <div
      className={
        fullHeight
          ? "flex min-h-0 flex-1 flex-col gap-2 bg-card/30 px-3 py-2"
          : "flex flex-col gap-2 border-b border-border/70 bg-card/50 px-3 py-2"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span className="font-medium text-foreground">{gt`External browser`}</span>
          {boundHost ? (
            <Badge variant="outline">{boundHost.label}</Badge>
          ) : binding ? (
            <Badge variant="outline">{gt`Connected browser (offline)`}</Badge>
          ) : (
            <span className="text-muted-foreground">{gt`Built-in preview`}</span>
          )}
          {activeEntry?.tab.sharedSessionWith && activeEntry.tab.sharedSessionWith.length > 0 ? (
            <Badge variant="secondary">{gt`Shared profile cookies`}</Badge>
          ) : null}
        </div>
        {canOperate ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {binding && !boundHost ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  void bindThread({
                    environmentId: threadRef.environmentId,
                    input: { threadId: threadRef.threadId, clientId: null },
                  })
                }
              >
                {gt`Unbind`}
              </Button>
            ) : null}
            {snapshot.hosts.map((host) => {
              const isBound = boundHost?.clientId === host.clientId;
              return (
                <Button
                  key={host.clientId}
                  size="xs"
                  variant={isBound ? "default" : "outline"}
                  aria-label={
                    isBound
                      ? gt`Using ${{ label: host.label }}. Click to switch back to the built-in browser`
                      : gt`Use ${{ label: host.label }}`
                  }
                  onClick={() =>
                    void bindThread({
                      environmentId: threadRef.environmentId,
                      input: {
                        threadId: threadRef.threadId,
                        clientId: isBound ? null : host.clientId,
                      },
                    })
                  }
                >
                  {isBound ? gt`Using ${{ label: host.label }}` : gt`Use ${{ label: host.label }}`}
                </Button>
              );
            })}
            {activeEntry ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setLiveViewOpen((open) => !open)}
                >
                  {liveViewOpen ? gt`Hide live view` : gt`Watch live`}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => control(activeEntry, "show-window")}
                >
                  {gt`Show window`}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    control(activeEntry, activeEntry.tab.paused ? "resume" : "take-control")
                  }
                >
                  {activeEntry.tab.paused ? gt`Hand back` : gt`Pause & use in browser`}
                </Button>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  onClick={() => control(activeEntry, "stop")}
                >
                  {gt`Stop`}
                </Button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      {canOperate
        ? handoffs.map((entry) => (
            <div
              key={entry.tab.tabId}
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs"
            >
              <span className="min-w-0 font-medium text-foreground">
                {gt`Agent needs you: ${{ reason: entry.tab.handoffReason }}`}
              </span>
              <div className="flex items-center gap-1.5">
                <Button size="xs" onClick={() => control(entry, "show-window")}>
                  {gt`Show tab`}
                </Button>
                <Button size="xs" variant="outline" onClick={() => control(entry, "resume")}>
                  {gt`Hand back`}
                </Button>
              </div>
            </div>
          ))
        : null}

      {liveViewOpen && activeEntry ? (
        <ExternalBrowserLiveViewport
          environmentId={threadRef.environmentId}
          clientId={activeEntry.host.clientId}
          hostLabel={activeEntry.host.label}
          tab={activeEntry.tab}
          docVisible={docVisible}
          fullHeight={fullHeight}
        />
      ) : fullHeight ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="space-y-1">
            <h3 className="text-sm font-medium text-foreground">
              {boundHost
                ? gt`Using ${{ label: boundHost.label }}`
                : binding
                  ? gt`Connected browser is offline`
                  : gt`Using external browser`}
            </h3>
            <p className="max-w-xs text-xs text-muted-foreground">
              {activeEntry
                ? activeEntry.tab.title || activeEntry.tab.url
                : boundHost
                  ? gt`Pages opened by this thread run directly in your browser window.`
                  : gt`Reconnect the browser extension or switch back to the built-in browser.`}
            </p>
          </div>
          {canOperate ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              {activeEntry ? (
                <>
                  <Button size="xs" variant="default" onClick={() => setLiveViewOpen(true)}>
                    {gt`Watch live`}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => control(activeEntry, "show-window")}
                  >
                    {gt`Show window`}
                  </Button>
                </>
              ) : null}
              {binding ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    void bindThread({
                      environmentId: threadRef.environmentId,
                      input: { threadId: threadRef.threadId, clientId: null },
                    })
                  }
                >
                  {gt`Switch to built-in browser`}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
