import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { environmentTurnedOff } from "@t3tools/client-runtime/state/connections";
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
import { mSource, msg, useGT } from "gt-react";
import { ArrowUpRightIcon, MonitorUpIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import type { MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { useConnectLinkedEnvironment } from "~/state/linkedThreadView";
import {
  canMoveThreadsAtom,
  dismissedThreadHandoffsAtom,
  openThreadHandoffDialog,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  linkedThreadRouteParams,
  linkedThreadSurface,
  type LinkedThreadSurface,
} from "../../linkedThreadSurface";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type HandoffShell = Pick<EnvironmentThreadShell, "environmentId" | "id" | "handoff"> & {
  readonly linkOrigin?: EnvironmentThreadShell["linkOrigin"];
};

/** Why the composer is closed while a thread moves away, or null when it is open. */
export function threadHandoffSendBlockReason(
  shell: Pick<EnvironmentThreadShell, "handoff"> | null | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  const handoff = shell?.handoff;
  if (!threadHandoffClosesComposer(handoff)) return null;
  return handoff.state === "departing"
    ? resolve(msg`Moving to ${{ machine: handoff.label }}`)
    : resolve(msg`Continues on ${{ machine: handoff.label }}`);
}

/**
 * Takes the client to where a moved thread continues, so the conversation reads as one thread:
 * follow a connected machine directly and pair an unknown one over the link. Keep the
 * read-only copy open while a saved machine is offline or switched off.
 */
export function ThreadHandoffFollower({
  shell,
}: {
  readonly shell: HandoffShell | null | undefined;
}) {
  const connected = useConnectedEnvironmentIds();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const handoff = shell?.handoff;
  if (shell == null || handoff?.state !== "departed") return null;
  const connectedThere = connected.includes(handoff.environmentId);
  if (
    environmentTurnedOff(catalog, handoff.environmentId) ||
    (!connectedThere && catalog.entries.has(handoff.environmentId))
  ) {
    return null;
  }
  const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
  return connectedThere ? (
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

/**
 * The notice for a thread's move to a linked machine: waiting (with a way to keep it here),
 * under way, moved (with a way to open it there), or failed (with a way to try again).
 */
export function useThreadHandoffBannerItem(
  shell: HandoffShell | null | undefined,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const adopt = useAtomCommand(threadHandoffEnvironment.adopt, { reportFailure: false });
  const [adopting, setAdopting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const dismissed = useAtomValue(dismissedThreadHandoffsAtom);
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
  if (shell == null || handoff === null) return null;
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
    case "departed":
      return {
        id,
        variant: "info",
        icon,
        title: gt`This thread continues on ${{ machine }}`,
        description: gt`This copy is read-only.`,
        actions: (
          <OpenOnDestination
            surface={linkedThreadSurface({
              viaEnvironmentId: shell.environmentId,
              environmentId: handoff.environmentId,
              threadId: handoff.threadId,
              label: machine,
              title: null,
            })}
          />
        ),
      };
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

function OpenOnDestination({ surface }: { readonly surface: LinkedThreadSurface }) {
  const gt = useGT();
  const navigate = useNavigate();
  const connected = useConnectedEnvironmentIds();
  const connection = useConnectLinkedEnvironment(null, surface);
  const machine = surface.label;
  const open = () => {
    if (connected.includes(surface.environmentId)) {
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(surface) });
      return;
    }
    // Before connecting: an attempt opens the thread only while the user is on the page it began on.
    void navigate({
      to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
      params: linkedThreadRouteParams(surface),
    });
    // The linked page shares this attempt. Back and reload must not start another one.
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    if (
      connection.state.phase !== "connecting" &&
      !environmentTurnedOff(catalog, surface.environmentId)
    ) {
      const wasSaved = catalog.entries.has(surface.environmentId);
      const attempt = new AbortController();
      const stop = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, (next) => {
        const removed = wasSaved && !next.entries.has(surface.environmentId);
        if (removed || environmentTurnedOff(next, surface.environmentId)) attempt.abort();
      });
      void connection.connect({ unasked: true, signal: attempt.signal }).finally(stop);
    }
  };
  return (
    <Button size="xs" variant="ghost" onClick={open}>
      {gt`Open on ${{ machine }}`}
      <ArrowUpRightIcon />
    </Button>
  );
}
