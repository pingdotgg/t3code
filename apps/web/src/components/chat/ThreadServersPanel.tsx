import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
  type DiscoveredLocalServer,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { useMessages, T, useGT, Var } from "gt-react";

import { CableIcon, GlobeIcon, SquareIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { type MouseEvent, useState } from "react";

import {
  resolveDiscoveredServerUrl,
  resolveExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "../../browser/browserTargetResolver";
import { readLocalApi } from "../../localApi";
import { cn, isMacPlatform } from "../../lib/utils";
import { useDiscoveredPortsState } from "../../portDiscoveryState";
import { useEnvironment } from "../../state/environments";
import {
  canForwardPorts,
  findPortForward,
  forwardedUrl,
  forwardPort,
  stopPortForward,
  useForwardLocality,
  usePortForwards,
} from "../../state/portForwards";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { openDiscoveredPort } from "../preview/openDiscoveredPort";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const SERVER_PAGE_COUNT = 4;

const serverKey = (server: DiscoveredLocalServer) => `${server.pid}:${server.port}`;

interface ThreadServersPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/** Local servers the thread's terminals and agent started. Hidden while none run. */
export function ThreadServersPanel(props: ThreadServersPanelProps) {
  return (
    // Adjacent rows share the hover delay, so the next row's tooltip opens at once.
    <TooltipProvider>
      <ThreadServersList key={`${props.environmentId}:${props.threadId}`} {...props} />
    </TooltipProvider>
  );
}

function ThreadServersList(props: ThreadServersPanelProps) {
  const m = useMessages();
  const gt = useGT();
  const discovery = useDiscoveredPortsState(props.environmentId, undefined, props.threadId);
  const servers = discovery.servers.filter(
    (server) =>
      (discovery.codespaceName !== undefined &&
        server.terminal === null &&
        server.agent === null) ||
      server.terminal?.threadId === props.threadId ||
      server.agent?.threadId === props.threadId,
  );
  const canOpen = useEnvironmentScope(props.environmentId, AuthPreviewOperateScope);
  const canStop = useAtomValue(
    previewEnvironment.stopLocalServer.permissionAtom(props.environmentId),
  );
  const environment = useEnvironment(props.environmentId);
  const supportsStop =
    environment?.serverConfig?.environment.capabilities.localServerStop === true ||
    discovery.codespaceName !== undefined;
  const forwards = usePortForwards();
  const forwardable =
    useEnvironmentScope(props.environmentId, AuthTerminalOperateScope) &&
    environment?.connection.phase === "connected" &&
    canForwardPorts(environment);
  const locality = useForwardLocality(forwardable ? props.environmentId : null);
  const canForward = locality === "remote";
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const resolveUrl = useAtomCommand(previewEnvironment.resolveUrl, { reportFailure: false });
  const stopServer = useAtomCommand(previewEnvironment.stopLocalServer, {
    label: "thread server stop",
  });
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [forwardingPort, setForwardingPort] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState(SERVER_PAGE_COUNT);

  if (servers.length === 0 && !discovery.codespaceName) return null;
  const externalClickLabel = isMacPlatform(navigator.platform) ? "⌘-click" : "Ctrl-click";
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const hiddenCount = Math.max(0, servers.length - visibleCount);

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const open = async (server: DiscoveredLocalServer, event: MouseEvent<HTMLElement>) => {
    if (event.button > 1) return;
    // Like links: modified and middle clicks go to the system browser.
    if (event.metaKey || event.ctrlKey || event.button === 1) {
      event.preventDefault();
      let requestedUrl = server.url;
      if (discovery.codespaceName !== undefined) {
        const resolution = await resolveUrl({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, url: server.url },
        });
        if (resolution._tag === "Failure") {
          if (!isAtomCommandInterrupted(resolution))
            reportFailure(gt`Unable to open in browser`, squashAtomCommandFailure(resolution));
          return;
        }
        requestedUrl = resolution.value;
      }
      const forwarding = requestedUrl === server.url && forwardable && locality !== "local";
      const url =
        requestedUrl !== server.url
          ? resolveDiscoveredServerUrl(props.environmentId, requestedUrl)
          : forwarding
            ? await forwardPort(props.environmentId, server.port, m).then(
                (forward) => forwardedUrl(forward, server.url),
                (error: unknown) => {
                  reportFailure(gt`Could not forward port ${{ port: server.port }}`, error);
                  return null;
                },
              )
            : resolveExternalServerUrl(props.environmentId, server.url);
      if (url === null) return;
      // Without a forward, a remote environment's localhost would open this machine's instead.
      if (
        !forwarding &&
        requestedUrl === server.url &&
        locality !== "local" &&
        tunnelsEnvironmentLoopback(environment?.entry.target) &&
        isLoopbackHost(new URL(url).hostname)
      ) {
        reportFailure(
          gt`Unable to open in browser`,
          new Error(
            gt`localhost:${{ port: server.port }} runs on another machine, and port forwarding isn't available for it right now.`,
          ),
        );
        return;
      }
      await readLocalApi()
        ?.shell.openExternal(url)
        .catch((error: unknown) => reportFailure(gt`Unable to open in browser`, error));
      return;
    }
    const result = await openDiscoveredPort({ threadRef, port: server, openPreview });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Unable to open preview`, squashAtomCommandFailure(result));
    }
  };

  const stop = async (server: DiscoveredLocalServer) => {
    if (server.pid === null || stoppingKey !== null) return;
    setStoppingKey(serverKey(server));
    const result = await stopServer({
      environmentId: props.environmentId,
      input: {
        pid: server.pid,
        port: server.port,
        ...(discovery.threadId ? { threadId: discovery.threadId } : {}),
        ...(server.processStartTime ? { processStartTime: server.processStartTime } : {}),
      },
    });
    setStoppingKey(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not stop server`, squashAtomCommandFailure(result));
    }
  };

  const toggleForward = async (server: DiscoveredLocalServer, forwarded: boolean) => {
    if (forwardingPort !== null) return;
    setForwardingPort(server.port);
    await (
      forwarded
        ? stopPortForward(props.environmentId, server.port)
        : forwardPort(props.environmentId, server.port, m)
    ).catch((error: unknown) =>
      reportFailure(gt`Could not forward port ${{ port: server.port }}`, error),
    );
    setForwardingPort(null);
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-servers-heading"
      title={gt({ context: "thread details section: running dev servers" })`Servers`}
    >
      {discovery.codespaceName && (
        <div className="px-2 py-1 text-2xs text-muted-foreground">
          {discovery.error
            ? gt`Codespace disconnected`
            : discovery.resources
              ? gt`Codespace · CPU ${{
                  cpu:
                    discovery.resources.cpuUtilization === null
                      ? gt`sampling`
                      : `${Math.round(discovery.resources.cpuUtilization * 100)}%`,
                }} · RAM ${{
                  used: (
                    (discovery.resources.totalMemoryBytes -
                      discovery.resources.availableMemoryBytes) /
                    1024 ** 3
                  ).toFixed(1),
                }} / ${{ total: (discovery.resources.totalMemoryBytes / 1024 ** 3).toFixed(1) }} GiB`
              : gt`Reading Codespace resources`}
        </div>
      )}
      <ul className="m-0 list-none p-0">
        {servers.slice(0, visibleCount).map((server, index) => {
          const key = serverKey(server);
          const stoppable = canStop && supportsStop && server.pid !== null;
          const forward = findPortForward(forwards, props.environmentId, server.port);
          const actionCount = Number(stoppable) + Number(canForward);
          return (
            <li
              key={key}
              data-thread-details-server-overflow={index >= SERVER_PAGE_COUNT || undefined}
              className="group relative flex items-center rounded-lg"
            >
              <Tooltip>
                <TooltipTrigger
                  delay={200}
                  render={
                    <ThreadDetailsControl
                      size="sm"
                      variant="ghost"
                      part="row"
                      multiline
                      disabled={!canOpen}
                      onClick={(event) => void open(server, event)}
                      onAuxClick={(event) => void open(server, event)}
                    />
                  }
                >
                  <GlobeIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  {/* The end padding keeps text clear of the stop button. */}
                  <span
                    className={cn(
                      "flex min-w-0 flex-1 flex-col gap-0.5",
                      actionCount === 1 && "pe-6",
                      actionCount === 2 && "pe-12",
                    )}
                  >
                    <span className="truncate text-sm font-medium leading-4 text-foreground/85">
                      localhost:{server.port}
                    </span>
                    <span className="truncate text-2xs font-normal leading-4 text-muted-foreground">
                      {[
                        // First, so the narrow panel truncates the less useful parts.
                        forward
                          ? gt({
                              context: "a remote dev server reachable on this machine's port",
                            })`Forwarded to :${{ port: forward.localPort }}`
                          : null,
                        server.terminal
                          ? gt({ context: "who started a dev server" })`Terminal`
                          : server.agent
                            ? gt({ context: "who started a dev server" })`Agent`
                            : gt({ context: "who started a dev server" })`Workspace`,
                        server.processName,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                </TooltipTrigger>
                <TooltipPopup side="left">
                  <T>
                    Open in the browser panel. <Var>{externalClickLabel}</Var> for your browser.
                  </T>
                </TooltipPopup>
              </Tooltip>
              {actionCount > 0 ? (
                <div
                  className={cn(
                    "absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5",
                    // A forward stays visible: it holds a port on this machine.
                    !forward &&
                      "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
                  )}
                >
                  {canForward ? (
                    <SharedTooltipTrigger
                      render={
                        <ThreadDetailsControl
                          size="icon-xs"
                          variant="ghost"
                          part="icon"
                          aria-pressed={forward !== undefined}
                          aria-label={
                            forward
                              ? gt`Stop forwarding localhost:${{ port: server.port }}`
                              : gt`Forward localhost:${{ port: server.port }} to this machine`
                          }
                          disabled={forwardingPort !== null}
                          onClick={() => void toggleForward(server, forward !== undefined)}
                        />
                      }
                      label={
                        forward ? (
                          <T>
                            Forwarded to localhost:<Var>{forward.localPort}</Var> on this machine.
                            Click to stop.
                          </T>
                        ) : (
                          <T>Forward to this machine, for any app here</T>
                        )
                      }
                      side="left"
                    >
                      {forwardingPort === server.port ? (
                        <Spinner aria-hidden size="xs" />
                      ) : (
                        <CableIcon
                          aria-hidden
                          className={cn("size-3.5", forward && "text-primary")}
                        />
                      )}
                    </SharedTooltipTrigger>
                  ) : null}
                  {stoppable ? (
                    <SharedTooltipTrigger
                      render={
                        <ThreadDetailsControl
                          size="icon-xs"
                          variant="ghost"
                          part="icon"
                          tone="destructive"
                          aria-label={gt`Stop localhost:${{ port: server.port }}`}
                          disabled={stoppingKey !== null}
                          onClick={() => void stop(server)}
                        />
                      }
                      label={
                        <>
                          <T>Stop server</T>
                        </>
                      }
                      side="left"
                    >
                      {stoppingKey === key ? (
                        <Spinner aria-hidden size="xs" />
                      ) : (
                        <SquareIcon aria-hidden className="size-3 fill-current" />
                      )}
                    </SharedTooltipTrigger>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {servers.length > SERVER_PAGE_COUNT ? (
        <ThreadDetailsControl
          variant="ghost"
          size="sm"
          onClick={() =>
            setVisibleCount(hiddenCount > 0 ? visibleCount + SERVER_PAGE_COUNT : SERVER_PAGE_COUNT)
          }
          part="row"
          tone="muted"
          className="w-full active:scale-100"
        >
          {hiddenCount > 0 ? (
            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
          ) : (
            <ChevronUpIcon aria-hidden className="size-4 shrink-0" />
          )}
          {hiddenCount > 0 ? (
            <T>
              Show <Var>{Math.min(hiddenCount, SERVER_PAGE_COUNT)}</Var> more
            </T>
          ) : (
            <T>Show less</T>
          )}
        </ThreadDetailsControl>
      ) : null}
    </ThreadDetailsSection>
  );
}
