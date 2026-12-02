import type {
  ComputerUseAccessLevel,
  ComputerUseApprovalRequest,
  ComputerUseCaller,
  ComputerUseSnapshot,
  ComputerUseWindowCandidate,
  DesktopComputerUseBridge,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useId, useState } from "react";

import {
  getComputerUseSnapshotStore,
  getDesktopComputerUseBridge,
  useDesktopComputerUseSnapshot,
} from "~/lib/desktopComputerUse";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function ComputerUseCoordinator() {
  const bridge = getDesktopComputerUseBridge();
  const snapshot = useDesktopComputerUseSnapshot(bridge);
  const titlebarHeight = useNativeTitlebarHeight();
  if (!bridge || !snapshot?.supported) return null;
  const request = snapshot.pendingRequest;
  return (
    <>
      {snapshot.activeGrant || snapshot.stopPending ? (
        <div
          className="fixed inset-x-3 z-[140] mx-auto w-fit max-w-[calc(100%-1.5rem)] rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-lg [-webkit-app-region:no-drag]"
          style={{ top: `calc(${titlebarHeight}px + 0.75rem)` }}
        >
          <ComputerUseSessionSummary bridge={bridge} snapshot={snapshot} />
        </div>
      ) : null}
      {request ? (
        <ComputerUseApproval
          key={request.requestId}
          bridge={bridge}
          request={request}
          supportsControl={snapshot.supportsControl}
        />
      ) : null}
    </>
  );
}

function useCallerLabel(caller: ComputerUseCaller) {
  const gt = useGT();
  if (caller.kind === "native-codey") {
    return caller.threadId
      ? gt("Native Y3 Codey · Thread {thread}", { thread: caller.threadId })
      : gt("Native Y3 Codey · {caller}", { caller: caller.label });
  }
  return gt("External MCP client · {client}", { client: caller.clientName || caller.label });
}

function CallerLabel({ caller }: { caller: ComputerUseCaller }) {
  const label = useCallerLabel(caller);
  return <span className="block wrap-anywhere">{label}</span>;
}

function useAccessLabels(): Record<ComputerUseAccessLevel, string> {
  const gt = useGT();
  return { view: gt("View only"), control: gt("View and control") };
}

function useWindowLabel(target: ComputerUseWindowCandidate) {
  const gt = useGT();
  return target.title
    ? gt("{app}: {window}", { app: target.appName, window: target.title })
    : gt("{app}: Untitled window", { app: target.appName });
}

function WindowLabel({ target }: { target: ComputerUseWindowCandidate }) {
  const label = useWindowLabel(target);
  return <span className="block wrap-anywhere">{label}</span>;
}

export function ComputerUseSessionSummary({
  bridge,
  snapshot,
}: {
  bridge: DesktopComputerUseBridge;
  snapshot: ComputerUseSnapshot;
}) {
  const gt = useGT();
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [previousGrant, setPreviousGrant] = useState(snapshot.activeGrant);
  if (snapshot.activeGrant && snapshot.activeGrant !== previousGrant) {
    setPreviousGrant(snapshot.activeGrant);
  }
  const grant = snapshot.activeGrant ?? previousGrant;

  async function stop() {
    setSending(true);
    setFailed(false);
    await getComputerUseSnapshotStore(bridge)
      .update(() => bridge.computerUseStop())
      .catch(() => setFailed(true));
    setSending(false);
  }

  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      role="region"
      aria-label={gt("Computer Use session")}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 text-xs">
          <div className="font-medium">
            <T>Computer Use</T>
          </div>
          {grant ? (
            <div className="max-w-sm text-muted-foreground [&>span]:line-clamp-2">
              <WindowLabel target={grant.target} />
              <CallerLabel caller={grant.caller} />
            </div>
          ) : null}
        </div>
        {grant ? (
          <Badge variant="outline">
            {grant.accessLevel === "view"
              ? gt("View only")
              : gt("Control", { $context: "Computer Use access level" })}
          </Badge>
        ) : null}
        <Button size="sm" variant="destructive" disabled={sending} onClick={stop}>
          {sending ? <T>Stopping…</T> : snapshot.stopPending ? <T>Retry stop</T> : <T>Stop</T>}
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="text-xs text-destructive">
          <T>Could not stop Computer Use. Check the local desktop host.</T>
        </p>
      ) : null}
    </div>
  );
}

function windowKey(window: ComputerUseWindowCandidate) {
  return JSON.stringify([window.pid, window.processStartTimeMs, window.bundleId, window.windowId]);
}

function ComputerUseApproval({
  bridge,
  request,
  supportsControl,
}: {
  bridge: DesktopComputerUseBridge;
  request: ComputerUseApprovalRequest;
  supportsControl: boolean;
}) {
  const gt = useGT();
  const accessLabels = useAccessLabels();
  const disclosureId = useId();
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{
    refresh: number;
    windows: ComputerUseWindowCandidate[] | null;
  } | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [accessLevel, setAccessLevel] = useState<ComputerUseAccessLevel>("view");
  const [acknowledged, setAcknowledged] = useState(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const currentResult = result?.refresh === refresh ? result : null;
  const windows = currentResult?.windows ?? [];
  const target = windows.find((candidate) => windowKey(candidate) === selectedKey);
  const canGrantControl = supportsControl && request.requestedAccessLevel === "control";
  const grantedLevel = canGrantControl ? accessLevel : "view";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads live windows from the local desktop host for this mounted approval request.
  useEffect(() => {
    let current = true;
    void bridge.computerUseListEligibleWindows().then(
      (windows) => {
        if (current) setResult({ refresh, windows });
      },
      () => {
        if (current) setResult({ refresh, windows: null });
      },
    );
    return () => {
      current = false;
    };
  }, [bridge, refresh]);

  async function respond(decision: "approve" | "deny") {
    if (sending || (decision === "approve" && (!target || !acknowledged))) return;
    setFailed(false);
    setSending(true);
    const requestId = request.requestId;
    await getComputerUseSnapshotStore(bridge)
      .update(() =>
        decision === "approve" && target
          ? bridge.computerUseApproveRequest({
              requestId,
              target,
              accessLevel: grantedLevel,
              disclosureAcknowledged: true,
            })
          : bridge.computerUseDenyRequest({ requestId }),
      )
      .catch(() => setFailed(true));
    setSending(false);
  }

  return (
    <Dialog open disablePointerDismissal>
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            <T>Approve Computer Use?</T>
          </DialogTitle>
          <DialogDescription>
            <T>Choose one window and the access you want to grant.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4 text-sm">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="font-medium">
                <CallerLabel caller={request.caller} />
              </div>
              <p className="whitespace-pre-wrap break-words text-muted-foreground">
                {request.reason}
              </p>
              <p className="text-muted-foreground">
                {gt("Requested access: {access}", {
                  access: accessLabels[request.requestedAccessLevel],
                })}
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">
                  <T>Target window</T>
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!currentResult || sending}
                  onClick={() => {
                    setSelectedKey(null);
                    setAcknowledged(false);
                    setRefresh(refresh + 1);
                  }}
                >
                  <T>Refresh list</T>
                </Button>
              </div>
              {!currentResult ? (
                <p role="status">
                  <T>Loading eligible windows…</T>
                </p>
              ) : currentResult.windows === null ? (
                <p role="alert">
                  <T>Could not load eligible windows. Refresh the list to try again.</T>
                </p>
              ) : windows.length === 0 ? (
                <p className="text-muted-foreground">
                  <T>
                    No eligible windows are open. Sensitive apps such as terminals, System Settings,
                    and password managers are excluded.
                  </T>
                </p>
              ) : (
                <Select<string>
                  value={selectedKey}
                  disabled={sending}
                  onValueChange={(key) => {
                    setSelectedKey(key);
                    setAcknowledged(false);
                  }}
                >
                  <SelectTrigger aria-label={gt("Target window")}>
                    <SelectValue placeholder={gt("Select a window")}>
                      {target ? <WindowLabel target={target} /> : undefined}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {windows.map((window) => (
                      <SelectItem key={windowKey(window)} value={windowKey(window)}>
                        <WindowLabel target={window} />
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <span className="font-medium">
                <T>Granted access</T>
              </span>
              <Select<ComputerUseAccessLevel>
                value={grantedLevel}
                disabled={sending || !canGrantControl}
                onValueChange={(level) => {
                  if (level) setAccessLevel(level);
                }}
              >
                <SelectTrigger aria-label={gt("Granted access")}>
                  <SelectValue>{accessLabels[grantedLevel]}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  <SelectItem value="view">{accessLabels.view}</SelectItem>
                  {canGrantControl ? (
                    <SelectItem value="control">{accessLabels.control}</SelectItem>
                  ) : null}
                </SelectPopup>
              </Select>
              {!supportsControl ? (
                <p className="text-muted-foreground">
                  <T>Computer Use is read-only. Control actions are currently unavailable.</T>
                </p>
              ) : null}
            </div>
            <label className="flex cursor-pointer items-start gap-2">
              <Checkbox
                aria-labelledby={disclosureId}
                checked={acknowledged}
                disabled={!target || sending}
                onCheckedChange={setAcknowledged}
              />
              <span id={disclosureId} className="text-muted-foreground">
                {request.caller.kind === "external-stdio" ? (
                  <T>
                    I understand that screenshots, accessibility content, and readbacks from this
                    window may be sent to the selected model provider and the external MCP client.
                    The client may retain those results.
                  </T>
                ) : (
                  <T>
                    I understand that screenshots, accessibility content, and readbacks from this
                    window may be sent to the selected model provider.
                  </T>
                )}
              </span>
            </label>
            {failed ? (
              <p role="alert">
                <T>Could not respond to the request. Refresh the window list or try again.</T>
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={sending} onClick={() => respond("deny")}>
            <T>Deny</T>
          </Button>
          <Button disabled={!target || !acknowledged || sending} onClick={() => respond("approve")}>
            <T>Approve</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
