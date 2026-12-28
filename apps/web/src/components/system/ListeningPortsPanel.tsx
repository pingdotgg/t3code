import { useAtomValue } from "@effect/atom-react";
import {
  groupListeningProcesses,
  type ListeningProcess,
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
import { Input } from "../ui/input";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DeferredSpinner } from "../ui/DeferredSpinner";
import { toastManager } from "../ui/toast";

export function ListeningPortsPanel({
  environmentId,
  hostLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly hostLabel: string;
}) {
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
      hostLabel={hostLabel}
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
  readonly hostLabel: string;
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
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState<ListeningProcess | null>(null);
  const groups = groupListeningProcesses(props.entries, props.context, search);
  const current =
    target &&
    groups
      .flatMap((group) => group.processes)
      .find(
        ({ primary }) =>
          primary.pid === target.primary.pid &&
          primary.startedAt === target.primary.startedAt &&
          primary.processName === target.primary.processName,
      );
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
      <div className="flex flex-wrap items-center gap-2">
        <NetworkIcon className="size-4 text-muted-foreground" />
        <h2 className="text-base font-semibold">{gt`Servers and ports`}</h2>
        <Badge variant="secondary">{props.entries.length}</Badge>
        <div className="ms-auto flex min-w-0 items-center gap-2">
          <Input
            type="search"
            size="sm"
            aria-label={gt`Search servers and ports`}
            placeholder={gt`Search servers and ports`}
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
          <Button variant="outline" size="sm" onClick={props.refresh}>
            <RefreshCwIcon />
            {gt`Refresh`}
          </Button>
        </div>
      </div>
      {groups.length === 0 && (
        <p className="p-6 text-center text-sm text-muted-foreground">
          {props.entries.length
            ? gt`No matching processes`
            : gt`No dev servers are listening on this environment.`}
        </p>
      )}
      {groups.map((group) => (
        <section key={group.title} className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">{m(group.title)}</h3>
          <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70">
            {group.processes.map(({ primary, ports }) => (
              <div
                key={primary.pid}
                className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
              >
                <div className="min-w-0 flex-1 basis-40">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{primary.processName}</span>
                    {primary.ownedByTerminal && <Badge variant="outline">{gt`Terminal`}</Badge>}
                  </div>
                  <p
                    className="truncate text-xs text-muted-foreground"
                    dir="ltr"
                    data-broadcast-private
                  >
                    {portLabel(primary)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {ports.map((entry) => (
                    <div className="flex items-center gap-0.5" key={entry.port}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!props.canOpen}
                        aria-label={gt`Open preview` + " · " + entry.port}
                        title={gt`Open preview`}
                        onClick={() => props.onOpen(entry)}
                      >
                        <GlobeIcon />
                        <span className="font-mono tabular-nums" dir="ltr">
                          :{entry.port}
                        </span>
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={gt`Copy URL` + " · " + entry.port}
                        title={gt`Copy URL`}
                        onClick={() => void copy(entry.port)}
                      >
                        <CopyIcon />
                      </Button>
                    </div>
                  ))}
                </div>
                {props.canKill && (
                  <Button
                    variant="ghost-destructive"
                    size="sm"
                    disabled={busy !== null}
                    aria-label={gt`Stop process` + " · " + portLabel(primary)}
                    onClick={() => setTarget({ primary, ports })}
                  >
                    {busy === primary.pid ? <DeferredSpinner /> : <SquareIcon />}
                    {gt`Stop`}
                  </Button>
                )}
              </div>
            ))}
          </div>
        </section>
      ))}
      <AlertDialog
        open={Boolean(current && props.canKill)}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
      >
        <AlertDialogPopup>
          {current && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {gt`Stop process?`}{" "}
                  <span className="text-muted-foreground" data-broadcast-private>
                    {props.hostLabel}
                  </span>
                </AlertDialogTitle>
                <AlertDialogDescription>{gt`Stop ${{ name: current.primary.processName }} (PID ${{ pid: String(current.primary.pid) }})? This closes all ports served by this process.`}</AlertDialogDescription>
                <div className="flex flex-wrap gap-1.5">
                  {current.ports.map(({ port }) => (
                    <Badge key={port} variant="secondary">
                      :{port}
                    </Badge>
                  ))}
                </div>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose
                  render={<Button variant="outline" />}
                >{gt`Cancel`}</AlertDialogClose>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setTarget(null);
                    setBusy(current.primary.pid);
                    void props.onKill(current.primary).finally(() => setBusy(null));
                  }}
                >{gt`Stop process`}</Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}
