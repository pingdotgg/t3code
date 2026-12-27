import { useAtomValue } from "@effect/atom-react";
import {
  groupListeningPorts,
  listeningPortUrl,
  portLabel,
  type PortContext,
} from "@t3tools/client-runtime/listening-ports";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { AuthPreviewOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ListeningPortEntry } from "@t3tools/contracts/listeningPorts";
import { useGT, useMessages } from "gt-react";
import { CopyIcon, GlobeIcon, NetworkIcon, RefreshCwIcon, SquareIcon } from "lucide-react";
import { useState } from "react";
import { resolveReachableExternalServerUrl } from "../../browser/browserTargetResolver";
import { useHostMonitorInView } from "../../hooks/useLiveHostResources";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { readLocalApi } from "../../localApi";
import { useQuietThreadShell } from "../../state/entities";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { focusedClipboard } from "../../threadPopoutStore";
import { openDiscoveredPort } from "../preview/openDiscoveredPort";
import { useCloseAppModal } from "../sidebar/mainAppLocation";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DeferredSpinner } from "../ui/DeferredSpinner";
import { toastManager } from "../ui/toast";

export function ListeningPortsPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const canRead = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const canOpen = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const canKill = useAtomValue(serverEnvironment.killPort.permissionAtom(environmentId));
  const inView = useHostMonitorInView();
  const query = useEnvironmentQuery(
    canRead && inView ? serverEnvironment.listeningPorts({ environmentId, input: {} }) : null,
  );
  const kill = useAtomCommand(serverEnvironment.killPort, { reportFailure: false });
  const preview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const close = useCloseAppModal();
  const { shownTarget } = useShownThreadRouteTarget();
  const threadRef =
    shownTarget?.kind === "server" && shownTarget.threadRef.environmentId === environmentId
      ? shownTarget.threadRef
      : null;
  const thread = useQuietThreadShell(threadRef);
  const open = async (entry: ListeningPortEntry) => {
    const url = listeningPortUrl(entry.port);
    if (threadRef) {
      const result = await openDiscoveredPort({
        threadRef,
        port: { ...entry, url, terminal: null },
        openPreview: preview,
      });
      if (result._tag === "Success") void close();
      else toastManager.add({ type: "error", title: gt`Unable to open preview` });
      return;
    }
    try {
      const resolved = resolveReachableExternalServerUrl(environmentId, url);
      await readLocalApi()?.shell.openExternal(resolved);
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Open a thread on this environment to preview this port.`,
      });
    }
  };
  if (!canRead) return <p>{gt`You don’t have permission to view listening ports.`}</p>;
  if (query.error)
    return (
      <div role="alert">
        {query.error} <Button onClick={query.refresh}>{gt`Try again`}</Button>
      </div>
    );
  if (!query.data) return <DeferredSpinner size="md" />;
  return (
    <ListeningPortsView
      entries={query.data}
      context={
        thread && threadRef
          ? {
              threadId: threadRef.threadId,
              projectId: thread.projectId,
              worktreePath: thread.worktreePath,
            }
          : null
      }
      refresh={query.refresh}
      canOpen={canOpen}
      onOpen={(entry) => void open(entry)}
      canKill={canKill}
      onKill={async ({ port, pid, startedAt, processName }) => {
        const result = await kill({
          environmentId,
          input: { port, pid, startedAt, processName },
        });
        if (result._tag === "Failure")
          toastManager.add({
            type: "error",
            title: gt`Could not stop server`,
            description: atomCommandFailureMessage(result, m),
          });
        query.refresh();
      }}
    />
  );
}

export function ListeningPortsView(props: {
  readonly entries: readonly ListeningPortEntry[];
  readonly context: PortContext | null;
  readonly refresh: () => void;
  readonly canOpen: boolean;
  readonly onOpen: (entry: ListeningPortEntry) => void;
  readonly canKill: boolean;
  readonly onKill: (entry: ListeningPortEntry) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [target, setTarget] = useState<ListeningPortEntry | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const copy = async (port: number) => {
    try {
      await focusedClipboard().writeText(listeningPortUrl(port));
      toastManager.add({ type: "success", title: gt`URL copied` });
    } catch {
      toastManager.add({ type: "error", title: gt`Could not copy URL` });
    }
  };
  return (
    <section className="space-y-4">
      <div className="flex items-center gap-2">
        <NetworkIcon className="size-4 text-muted-foreground" />
        <h2 className="text-base font-semibold">{gt`Listening ports`}</h2>
        <Badge variant="success">{gt`Live`}</Badge>
        <div className="ms-auto">
          <Button variant="outline" size="sm" onClick={props.refresh}>
            <RefreshCwIcon />
            {gt`Refresh`}
          </Button>
        </div>
      </div>
      {props.entries.length === 0 && (
        <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">{gt`No dev servers are listening on this environment.`}</p>
      )}
      {groupListeningPorts(props.entries, props.context).map((group) => (
        <div
          key={m(group.title)}
          className="overflow-hidden rounded-xl border border-border/70 bg-card"
        >
          <h3 className="flex items-center gap-2 border-b border-border/60 bg-muted/40 px-4 py-2 text-xs font-medium text-muted-foreground">
            {m(group.title)} <Badge variant="secondary">{group.entries.length}</Badge>
          </h3>
          <div className="divide-y divide-border/60">
            {group.entries.map((entry) => (
              <div
                key={`${entry.pid}:${entry.port}`}
                className="flex flex-wrap items-center gap-3 px-4 py-3"
              >
                <span
                  className="w-16 shrink-0 rounded-md border border-border bg-background px-2 py-1 text-center font-mono text-sm font-medium tabular-nums"
                  dir="ltr"
                >
                  :{entry.port}
                </span>
                <div className="min-w-0 flex-1 basis-36">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{entry.processName}</span>
                    {entry.ownedByTerminal && <Badge variant="outline">{gt`Terminal`}</Badge>}
                  </div>
                  <p
                    className="truncate text-xs text-muted-foreground"
                    dir="ltr"
                    data-broadcast-private
                  >
                    {portLabel(entry)}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!props.canOpen}
                    onClick={() => props.onOpen(entry)}
                  >
                    <GlobeIcon />
                    {gt`Open preview`}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => void copy(entry.port)}>
                    <CopyIcon />
                    {gt`Copy URL`}
                  </Button>
                  {props.canKill && (
                    <Button
                      variant="ghost-destructive"
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => setTarget(entry)}
                    >
                      {busy === entry.pid ? <DeferredSpinner /> : <SquareIcon />}
                      {gt`Kill`}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
      <AlertDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
      >
        <AlertDialogPopup>
          {target && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{gt`Kill port ${{ port: String(target.port) }}?`}</AlertDialogTitle>
                <AlertDialogDescription>{gt`Stop ${{ name: target.processName }} (PID ${{ pid: String(target.pid) }})? This closes all ports served by this process.`}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose
                  render={<Button variant="outline" />}
                >{gt`Cancel`}</AlertDialogClose>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setTarget(null);
                    setBusy(target.pid);
                    void props.onKill(target).then(() => setBusy(null));
                  }}
                >{gt`Kill port`}</Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}
