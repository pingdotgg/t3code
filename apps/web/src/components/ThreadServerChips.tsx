import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthPreviewOperateScope,
  type DiscoveredLocalServer,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { previewEnvironment } from "../state/preview";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { openDiscoveredPort } from "./preview/openDiscoveredPort";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "./ui/toast";

/**
 * One small `:port` chip per local server the thread started. A click opens it in the thread's
 * browser panel, as thread details does, then `onOpened` brings the thread forward.
 */
export function ThreadServerChips(props: {
  readonly threadRef: ScopedThreadRef;
  readonly servers: ReadonlyArray<DiscoveredLocalServer>;
  readonly onOpened: (threadRef: ScopedThreadRef) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const canOpen = useEnvironmentScope(props.threadRef.environmentId, AuthPreviewOperateScope);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  if (props.servers.length === 0) return null;

  const open = async (server: DiscoveredLocalServer) => {
    const result = await openDiscoveredPort({
      threadRef: props.threadRef,
      port: server,
      openPreview,
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to open preview`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
        }),
      );
      return;
    }
    props.onOpened(props.threadRef);
  };

  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1", props.className)}>
      {props.servers.map((server) => (
        <SharedTooltipTrigger
          key={`${server.pid}:${server.port}`}
          render={
            <button
              type="button"
              disabled={!canOpen}
              aria-label={gt`Open ${{ url: server.url }} in the browser panel`}
              onPointerDown={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                void open(server);
              }}
              className="inline-flex h-4 items-center rounded-sm border px-1 font-mono text-3xs leading-none text-secondary-label tabular-nums outline-none enabled:cursor-pointer enabled:hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={server.url}
        >
          :{server.port}
        </SharedTooltipTrigger>
      ))}
    </span>
  );
}
