import {
  AuthPreviewOperateScope,
  type EnvironmentId,
  type ExternalBrowserControlAction,
  type ExternalBrowserOriginDecision,
  type ExternalBrowserTabSummary,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useExternalBrowserMedia, useExternalBrowserSnapshot } from "~/state/externalBrowser";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { AgentCursorMark } from "./AgentBrowserCursor";

const SCREENCAST_RENEW_MS = 15_000;

function ExternalBrowserLiveViewport({
  environmentId,
  hostLabel,
  tab,
}: {
  readonly environmentId: EnvironmentId;
  readonly hostLabel: string;
  readonly tab: ExternalBrowserTabSummary;
}) {
  const gt = useGT();
  const { framesByTabId, pointersByTabId } = useExternalBrowserMedia(environmentId);
  const [renderedSize, setRenderedSize] = useState<{ width: number; height: number } | null>(null);

  const activeFrame = framesByTabId[tab.tabId];
  const activePointer = pointersByTabId[tab.tabId];
  const cursorLeft =
    activePointer && renderedSize && activePointer.viewportWidth > 0
      ? (activePointer.x / activePointer.viewportWidth) * renderedSize.width
      : null;
  const cursorTop =
    activePointer && renderedSize && activePointer.viewportHeight > 0
      ? (activePointer.y / activePointer.viewportHeight) * renderedSize.height
      : null;

  return (
    <div className="relative overflow-hidden rounded-lg border border-border/70 bg-black">
      {activeFrame ? (
        <div className="relative mx-auto w-full">
          <img
            src={`data:image/jpeg;base64,${activeFrame.dataBase64}`}
            alt={tab.title ?? gt`External browser live view`}
            className="block max-h-80 w-full object-contain"
            onLoad={(event) => {
              const target = event.currentTarget;
              setRenderedSize({ width: target.clientWidth, height: target.clientHeight });
            }}
          />
          {activePointer && cursorLeft !== null && cursorTop !== null ? (
            <AgentCursorMark
              phase={activePointer.phase}
              sequence={activePointer.sequence}
              left={cursorLeft}
              top={cursorTop}
              controller={tab.paused ? "human" : "agent"}
            />
          ) : null}
        </div>
      ) : (
        <div className="px-4 py-8 text-center text-xs text-muted-foreground">
          {gt`Waiting for live frame from ${hostLabel}… (Keep the agent window unminimized to stream.)`}
        </div>
      )}
      {activePointer?.targetLabel ? (
        <div className="border-t border-border/60 bg-background/85 px-2.5 py-1 text-2xs text-muted-foreground">
          {activePointer.phase === "click"
            ? gt`Clicked: ${activePointer.targetLabel}`
            : gt`Looking at: ${activePointer.targetLabel}`}
        </div>
      ) : null}
    </div>
  );
}

export function ExternalBrowserBanner({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const snapshot = useExternalBrowserSnapshot(threadRef.environmentId);
  const bindThread = useAtomCommand(previewEnvironment.externalBrowserBindThread);
  const resolveApproval = useAtomCommand(previewEnvironment.externalBrowserResolveOriginApproval);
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
  const pendingApprovals = snapshot.hosts.flatMap((host) =>
    host.pendingApprovals.filter((approval) => approval.threadId === threadRef.threadId),
  );
  const handoffs = threadTabs.filter(({ tab }) => tab.handoffReason);
  const [resolvingApprovalIds, setResolvingApprovalIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const decide = async (
    approval: (typeof pendingApprovals)[number],
    decision: ExternalBrowserOriginDecision,
  ) => {
    if (resolvingApprovalIds.has(approval.approvalId)) return;
    setResolvingApprovalIds((ids) => new Set(ids).add(approval.approvalId));
    await resolveApproval({
      environmentId: threadRef.environmentId,
      input: { clientId: approval.clientId, approvalId: approval.approvalId, decision },
    });
    setResolvingApprovalIds((ids) => {
      const next = new Set(ids);
      next.delete(approval.approvalId);
      return next;
    });
  };

  const control = (entry: (typeof threadTabs)[number], action: ExternalBrowserControlAction) =>
    void controlHost({
      environmentId: threadRef.environmentId,
      input: { clientId: entry.host.clientId, tabId: entry.tab.tabId, action },
    });

  const screencastClientId = liveViewOpen ? activeEntry?.host.clientId : undefined;
  const screencastTabId = liveViewOpen ? activeEntry?.tab.tabId : undefined;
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
    <div className="flex flex-col gap-2 border-b border-border/70 bg-card/50 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span className="font-medium text-foreground">{gt`External browser`}</span>
          {boundHost ? (
            <Badge variant="outline">{boundHost.label}</Badge>
          ) : binding ? (
            <Badge variant="outline">{`${binding.clientId} (${gt`offline`})`}</Badge>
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
                  {isBound ? gt`Using ${host.label}` : gt`Use ${host.label}`}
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
                  {activeEntry.tab.paused ? gt`Hand back` : gt`Take control`}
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
                {gt`Agent needs you: ${entry.tab.handoffReason}`}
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

      {canOperate
        ? pendingApprovals.map((approval) => {
            const resolving = resolvingApprovalIds.has(approval.approvalId);
            return (
              <div
                key={approval.approvalId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium text-foreground">
                    {gt`Allow agent to open ${approval.origin}?`}
                  </div>
                  <div className="truncate text-2xs text-muted-foreground">{approval.url}</div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    disabled={resolving}
                    onClick={() => void decide(approval, "allow-thread")}
                  >
                    {gt`Allow`}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={resolving}
                    onClick={() => void decide(approval, "allow-always")}
                  >
                    {gt`Always`}
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={resolving}
                    onClick={() => void decide(approval, "deny")}
                  >
                    {gt`Deny`}
                  </Button>
                </div>
              </div>
            );
          })
        : null}

      {liveViewOpen && activeEntry ? (
        <ExternalBrowserLiveViewport
          environmentId={threadRef.environmentId}
          hostLabel={activeEntry.host.label}
          tab={activeEntry.tab}
        />
      ) : null}
    </div>
  );
}
