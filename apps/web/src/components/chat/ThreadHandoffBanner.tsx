import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadAwaitsAdoption,
  threadHandoffClosesComposer,
} from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useLocale, Var } from "gt-react";
import { ArrowUpRightIcon, MonitorUpIcon, TriangleAlertIcon } from "lucide-react";
import { useId, useState } from "react";

import { m, type MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useConnectedEnvironmentIds } from "~/state/environments";
import {
  canMoveThreadsAtom,
  dismissedLeftOutNoticesAtom,
  dismissedThreadHandoffsAtom,
  openThreadHandoffDialog,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button, InlineButton } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type HandoffShell = Pick<EnvironmentThreadShell, "environmentId" | "id" | "handoff"> & {
  readonly linkOrigin?: EnvironmentThreadShell["linkOrigin"];
  readonly handoffLeftOut?: EnvironmentThreadShell["handoffLeftOut"];
};

const INLINE_LEFT_OUT_PATHS = 3;

function LeftOutDescription({
  paths,
  total,
}: NonNullable<EnvironmentThreadShell["handoffLeftOut"]>) {
  const gt = useGT();
  const locale = useLocale();
  const tooltipId = useId();

  if (total > INLINE_LEFT_OUT_PATHS) {
    const [first, second, third] = paths
      .slice(0, INLINE_LEFT_OUT_PATHS)
      .map((path) => <MiddleTruncate key={path} value={path} />);
    const more = (
      <Tooltip>
        <TooltipTrigger aria-describedby={tooltipId} render={<InlineButton tone="muted" />}>
          {gt`and ${{ count: total - INLINE_LEFT_OUT_PATHS }} more`}
        </TooltipTrigger>
        <TooltipPopup id={tooltipId} role="tooltip">
          <ul>
            {paths.map((path) => (
              <li key={path}>
                <MiddleTruncate value={path} />
              </li>
            ))}
          </ul>
        </TooltipPopup>
      </Tooltip>
    );
    return (
      <T>
        Left out <Var>{first}</Var>, <Var>{second}</Var>, <Var>{third}</Var>, <Var>{more}</Var>:
        each has its own Git history.
      </T>
    );
  }

  if (paths.length === 1) {
    return (
      <T>
        Left out{" "}
        <Var>
          <MiddleTruncate value={paths[0]!} />
        </Var>
        : it has its own Git history.
      </T>
    );
  }

  const pathList = new Intl.ListFormat(locale)
    .formatToParts(paths)
    .map(({ type, value }) =>
      type === "element" ? <MiddleTruncate key={value} value={value} /> : value,
    );
  return (
    <T>
      Left out <Var>{pathList}</Var>: each has its own Git history.
    </T>
  );
}

/** Why the composer is closed while a thread moves away, or null when it is open. */
export function threadHandoffSendBlockReason(
  shell: Pick<EnvironmentThreadShell, "handoff"> | null | undefined,
  resolve: MessageResolver = m,
): string | null {
  const handoff = shell?.handoff;
  if (!threadHandoffClosesComposer(handoff)) return null;
  return handoff.state === "departing"
    ? resolve(msg`Moving to ${{ machine: handoff.label }}`)
    : resolve(msg`Continues on ${{ machine: handoff.label }}`);
}

/**
 * Takes the client to where a moved thread continues, so the conversation reads as one thread:
 * its own connection to that machine when it has one, else a view over the link that pairs
 * with the machine by itself.
 */
export function ThreadHandoffFollower({
  shell,
}: {
  readonly shell: HandoffShell | null | undefined;
}) {
  const connected = useConnectedEnvironmentIds();
  const handoff = shell?.handoff;
  if (shell == null || handoff?.state !== "departed") return null;
  const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
  return connected.includes(handoff.environmentId) ? (
    <Navigate to="/$environmentId/$threadId" params={buildThreadRouteParams(there)} replace />
  ) : (
    <Navigate
      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
      params={linkedThreadRouteParams({ viaEnvironmentId: shell.environmentId, ...there })}
      search={{ connect: true }}
      replace
    />
  );
}

export function useThreadHandoffBannerItem(
  shell: HandoffShell | null | undefined,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const navigate = useNavigate();
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const adopt = useAtomCommand(threadHandoffEnvironment.adopt, { reportFailure: false });
  const [adopting, setAdopting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const connected = useConnectedEnvironmentIds();
  const dismissed = useAtomValue(dismissedThreadHandoffsAtom);
  const [dismissedLeftOut, setDismissedLeftOut] = useAtom(dismissedLeftOutNoticesAtom);
  const canMove = useAtomValue(
    canMoveThreadsAtom(shell?.environmentId ?? ("" as HandoffShell["environmentId"])),
  );
  // Adopting is local to this machine, so it does not need linked environments switched on.
  const canAdopt = useAtomValue(
    threadHandoffEnvironment.adopt.permissionAtom(shell?.environmentId ?? null),
  );
  const handoff = shell?.handoff ?? null;
  if (shell != null && handoff === null && threadAwaitsAdoption(shell)) {
    const origin = shell.linkOrigin?.label ?? "";
    return {
      id: `thread-handoff:${shell.id}:adopt`,
      variant: "info",
      icon: <MonitorUpIcon />,
      title: gt`This thread was moved here over a limited link`,
      description: gt`Its agent can change only what ${{ origin }} started here and cannot use this machine's links, until you make it a normal thread.`,
      ...(canAdopt
        ? {
            actions: (
              <Button
                size="xs"
                variant="ghost"
                disabled={adopting}
                onClick={() => {
                  setAdopting(true);
                  void adopt({
                    environmentId: shell.environmentId,
                    input: { threadId: shell.id },
                  }).then((result) => {
                    setAdopting(false);
                    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
                    const error = squashAtomCommandFailure(result);
                    toastManager.add(
                      stackedThreadToast({
                        type: "error",
                        title: gt`Could not make it a normal thread`,
                        ...(error instanceof Error ? { description: error.message } : {}),
                      }),
                    );
                  });
                }}
              >
                {gt`Make it a normal thread`}
              </Button>
            ),
          }
        : {}),
    };
  }
  if (shell == null) return null;
  if (handoff === null) {
    const leftOut = shell.handoffLeftOut;
    const dismissalKey = `${shell.environmentId}:${shell.id}`;
    if (!leftOut?.paths.length || dismissedLeftOut.has(dismissalKey)) return null;
    const machine = shell.linkOrigin?.label;
    return {
      id: `thread-handoff:${shell.id}:left-out`,
      variant: "info",
      icon: <MonitorUpIcon />,
      title: machine ? gt`Moved here from ${{ machine }}` : gt`Moved here from another machine`,
      description: <LeftOutDescription paths={leftOut.paths} total={leftOut.total} />,
      dismissLabel: gt`Dismiss`,
      onDismiss: () => setDismissedLeftOut((current) => new Set([...current, dismissalKey])),
    };
  }
  const id = `thread-handoff:${shell.id}:${handoff.handoffId}:${handoff.state}`;
  const icon = <MonitorUpIcon />;
  const machine = handoff.label;
  switch (handoff.state) {
    case "pending":
      return {
        id,
        variant: "info",
        icon,
        title: gt`Moving to ${{ machine }} when this turn ends`,
        description: gt`Sending a message keeps it here instead.`,
        actions: (
          <Button
            size="xs"
            variant="ghost"
            disabled={cancelling || !canMove}
            onClick={() => {
              setCancelling(true);
              void cancel({
                environmentId: shell.environmentId,
                input: { threadId: shell.id },
              }).then((result) => {
                setCancelling(false);
                if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
                const error = squashAtomCommandFailure(result);
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: gt`Could not cancel the move`,
                    ...(error instanceof Error ? { description: error.message } : {}),
                  }),
                );
              });
            }}
          >
            {gt`Keep it here`}
          </Button>
        ),
      };
    case "departing":
      return { id, variant: "info", icon, title: gt`Moving to ${{ machine }}…` };
    case "departed": {
      const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
      return {
        id,
        variant: "info",
        icon,
        title: gt`This thread continues on ${{ machine }}`,
        description: gt`This copy is read-only.`,
        actions: (
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              // Without a connection to that machine, this one reads the thread over its link.
              void (connected.includes(handoff.environmentId)
                ? navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(there),
                  })
                : navigate({
                    to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
                    params: linkedThreadRouteParams({
                      viaEnvironmentId: shell.environmentId,
                      ...there,
                    }),
                  }))
            }
          >
            {gt`Open on ${{ machine }}`}
            <ArrowUpRightIcon />
          </Button>
        ),
      };
    }
    case "failed":
      if (dismissed.has(handoff.handoffId)) return null;
      return {
        id,
        variant: "error",
        icon: <TriangleAlertIcon />,
        title: gt`Could not move to ${{ machine }}`,
        description: handoff.lastError,
        ...(canMove
          ? {
              actions: (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    openThreadHandoffDialog(scopeThreadRef(shell.environmentId, shell.id))
                  }
                >
                  {gt`Try again`}
                </Button>
              ),
            }
          : {}),
        dismissLabel: gt`Dismiss`,
        onDismiss: () => {
          // Hidden here at once; clearing it on the environment closes it on every client.
          appAtomRegistry.set(
            dismissedThreadHandoffsAtom,
            new Set([...dismissed, handoff.handoffId]),
          );
          void cancel({
            environmentId: shell.environmentId,
            input: { threadId: shell.id, handoffId: handoff.handoffId },
          });
        },
      };
  }
}
