import { useAtomValue } from "@effect/atom-react";
import {
  type RemoteDesktopAvailability,
  remoteDesktopHostNote,
  remoteDesktopUnavailableText,
  remoteDesktopViewLabel,
} from "@t3tools/client-runtime/remote-desktop";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { KeyboardIcon, MonitorIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { use, useRef, useState } from "react";

import { type ServerBrowserHandle, ServerBrowserSurface } from "~/browser/ServerBrowserSurface";
import { HiddenThreadContext } from "~/components/chat/backgroundThread";
import { Button } from "~/components/ui/button";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useEnvironmentLabel } from "~/state/environments";
import { useRemoteDesktopAvailability } from "~/state/remoteDesktop";
import { serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";

/** An environment's own desktop, beside a thread. */
export function RemoteDesktopPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
}) {
  const { environmentId } = props;
  const m = useMessages();
  // A thread kept mounted under Settings or Usage is out of sight like a closed panel.
  const visible = props.visible && !use(HiddenThreadContext);
  return (
    <RemoteDesktopView
      environmentId={environmentId}
      visible={visible}
      availability={useRemoteDesktopAvailability(environmentId)}
      label={useEnvironmentLabel(environmentId)}
      hostNote={remoteDesktopHostNote(
        useAtomValue(
          serverEnvironment.configValueAtom(environmentId),
          (config) => config?.environment.platform.os,
        ),
        m,
      )}
    />
  );
}

/**
 * Connecting takes the screen from any other viewer, so a session starts only from the Connect
 * button and is over once the view is left or stops being available.
 */
export function RemoteDesktopView(props: {
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly availability: RemoteDesktopAvailability;
  readonly label: string | null;
  readonly hostNote: string | null;
}) {
  const { environmentId, visible, availability, label, hostNote } = props;
  const gt = useGT();
  const m = useMessages();
  const touch = useMediaQuery({ pointer: "coarse" });
  const surfaceRef = useRef<ServerBrowserHandle | null>(null);
  const [connected, setConnected] = useState(false);
  const [ended, setEnded] = useState<"superseded" | "dropped" | null>(null);
  // Coming back to the tab, or regaining access, must not reopen a session unasked.
  if (connected && (!visible || availability !== "available")) setConnected(false);

  if (connected && availability === "available") {
    return (
      <ServerBrowserSurface
        ref={surfaceRef}
        environmentId={environmentId}
        desktop
        visible={visible}
        className="size-full"
        onEnded={(reason) => {
          setConnected(false);
          setEnded(reason);
        }}
        controlAction={
          <span className="flex items-center gap-1">
            {touch ? (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Show keyboard`}
                onClick={() => surfaceRef.current?.focusKeyboard()}
              >
                <KeyboardIcon />
              </Button>
            ) : null}
            <Button variant="outline" size="xs" onClick={() => setConnected(false)}>
              <T>Disconnect</T>
            </Button>
          </span>
        }
      />
    );
  }

  return (
    <div className="scrollbar-gutter-both flex size-full flex-col items-center justify-center gap-3 overflow-y-auto p-6 text-center text-sm text-muted-foreground">
      <MonitorIcon className="size-6 opacity-60" />
      {availability === "available" ? (
        <>
          <p className="max-w-sm font-medium text-foreground" dir="auto">
            {label === null ? (
              m(remoteDesktopViewLabel)
            ) : (
              <T>
                Desktop of <Var>{<bdi dir={textDirection(label)}>{label}</bdi>}</Var>
              </T>
            )}
          </p>
          {ended ? (
            <p role="status" className="max-w-sm">
              {ended === "superseded" ? (
                <T>Another device connected to this desktop, so this one disconnected.</T>
              ) : (
                <T>The connection to this desktop was lost.</T>
              )}
            </p>
          ) : null}
          <p className="max-w-sm">
            <T>
              You will see this machine's screen and control its keyboard and mouse. Connecting
              disconnects any other device viewing it.
            </T>
            {hostNote === null ? null : ` ${hostNote}`}
          </p>
          <Button
            size="sm"
            onClick={() => {
              setEnded(null);
              setConnected(true);
            }}
          >
            {ended ? <T>Reconnect</T> : <T>Connect</T>}
          </Button>
        </>
      ) : (
        <>
          <p role="status" className="max-w-sm">
            {remoteDesktopUnavailableText(availability, m)}
          </p>
          {availability === "off" ? (
            <Button
              size="sm"
              variant="outline"
              // Labs opens on this machine alone: on all of them the switch would turn every
              // desktop on, or lock over one that cannot share its own.
              render={
                <Link
                  to="/settings/labs"
                  search={{ machine: environmentId }}
                  hash="remote-desktop"
                />
              }
            >
              <T>Open Labs</T>
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}
