import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthPreviewOperateScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { useMessages, T, useGT, Var } from "gt-react";

import {
  CableIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  GlobeIcon,
  SquareIcon,
} from "lucide-react";
import { memo, type MouseEvent, useState } from "react";

import {
  resolveExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "../../browser/browserTargetResolver";
import { readLocalApi } from "../../localApi";
import { cn, isMacPlatform } from "../../lib/utils";
import { useThreadDiscoveredPorts } from "../../portDiscoveryState";
import { readEnvironment } from "../../state/environments";
import {
  canForwardPorts,
  findPortForward,
  forwardedUrl,
  forwardPort,
  stopPortForward,
  useForwardLocality,
  usePortForwards,
} from "../../state/portForwards";
import { environmentPresentations } from "../../state/presentation";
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

// The details card builds this element inside a render prop, so each server config push re-creates it.
export const ThreadServersPanel = memo(function ThreadServersPanel(props: ThreadServersPanelProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const servers = useThreadDiscoveredPorts(props);
  return (
    <ThreadDetailsSection
      headingId="thread-details-servers-heading"
      title={gt`Servers and ports`}
      actions={
        <ThreadDetailsControl
          part="meta"
          variant="ghost"
          onClick={() =>
            void navigate({
              to: "/system",
              search: { environmentId: props.environmentId, tab: "ports" },
            })
          }
        >
          {gt`All listening ports`}
          <ChevronRightIcon aria-hidden className="size-3" />
        </ThreadDetailsControl>
      }
    >
      {servers.length > 0 ? (
        <ThreadServersList
          key={`${props.environmentId}:${props.threadId}`}
          {...props}
          servers={servers}
        />
      ) : null}
    </ThreadDetailsSection>
  );
});

function ThreadServersList(
  props: ThreadServersPanelProps & { readonly servers: readonly DiscoveredLocalServer[] },
) {
  const m = useMessages();
  const gt = useGT();
  const { servers } = props;
  const canOpen = useEnvironmentScope(props.environmentId, AuthPreviewOperateScope);
  const canStop = useAtomValue(
    previewEnvironment.stopLocalServer.permissionAtom(props.environmentId),
  );
  const presentationAtom = environmentPresentations.presentationAtom(props.environmentId);
  const supportsStop = useAtomValue(
    presentationAtom,
    (presentation) => presentation?.serverConfig?.environment.capabilities.localServerStop === true,
  );
  const canForwardEnv = useAtomValue(
    presentationAtom,
    (presentation) =>
      presentation?.connection.phase === "connected" && canForwardPorts(presentation),
  );
  const forwards = usePortForwards();
  const forwardable =
    useEnvironmentScope(props.environmentId, AuthTerminalOperateScope) && canForwardEnv;
  const locality = useForwardLocality(forwardable ? props.environmentId : null);
  const canForward = locality === "remote";
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const stopServer = useAtomCommand(previewEnvironment.stopLocalServer, {
    label: "thread server stop",
  });
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [forwardingPort, setForwardingPort] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState(SERVER_PAGE_COUNT);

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
      // This machine's browser reaches another environment's loopback only through a forward.
      // Starting a forward runs the probe; only a confirmed local environment opens directly.
      const forwarding = forwardable && locality !== "local";
      const url = forwarding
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
        locality !== "local" &&
        tunnelsEnvironmentLoopback(readEnvironment(props.environmentId)?.entry.target) &&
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
      input: { pid: server.pid, port: server.port },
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
    <TooltipProvider>
      <ul className="m-0 list-none p-0">
        {servers.slice(0, visibleCount).map((server, index) => {
          const key = serverKey(server);
          const stoppable = canStop && supportsStop && server.pid !== null;
          const forward = findPortForward(forwards, props.environmentId, server.port);
          return (
            <li
              key={key}
              data-thread-details-server-overflow={index >= SERVER_PAGE_COUNT || undefined}
              className="flex items-center"
            >
              <Tooltip>
                <TooltipTrigger
                  delay={200}
                  render={
                    <ThreadDetailsControl
                      size="sm"
                      variant="ghost"
                      part="row"
                      className="flex-1"
                      multiline
                      disabled={!canOpen}
                      onClick={(event) => void open(server, event)}
                      onAuxClick={(event) => void open(server, event)}
                    />
                  }
                >
                  <GlobeIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-2xs font-normal leading-4 text-muted-foreground">
                    <span className="flex items-baseline gap-1.5">
                      <span className="shrink-0 text-sm font-medium leading-4 text-foreground/85">
                        localhost:{server.port}
                      </span>
                      <span className="truncate">
                        {server.terminal === null
                          ? gt({ context: "who started a dev server" })`Agent`
                          : gt({ context: "who started a dev server" })`Terminal`}
                      </span>
                    </span>
                    {server.processName || server.pid !== null ? (
                      <span className="flex gap-1.5">
                        {server.processName ? (
                          <span className="truncate" dir="ltr">
                            {server.processName}
                          </span>
                        ) : null}
                        {server.pid !== null ? (
                          <span className="shrink-0 tabular-nums">{gt`PID ${{ pid: String(server.pid) }}`}</span>
                        ) : null}
                      </span>
                    ) : null}
                    {forward ? (
                      <span className="truncate text-primary">
                        {gt({
                          context: "a remote dev server reachable on this machine's port",
                        })`Forwarded to :${{ port: forward.localPort }}`}
                      </span>
                    ) : null}
                  </span>
                </TooltipTrigger>
                <TooltipPopup side="left">
                  {server.processName ? <div dir="ltr">{server.processName}</div> : null}
                  <T>
                    Open in the browser panel. <Var>{externalClickLabel}</Var> for your browser.
                  </T>
                </TooltipPopup>
              </Tooltip>
              {canForward || stoppable ? (
                <div className="flex shrink-0 items-center gap-0.5 pe-1">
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
    </TooltipProvider>
  );
}
