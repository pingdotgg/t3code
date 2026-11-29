import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  defaultHandoffTarget,
  threadHandoffClosesComposer,
} from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { msg, useGT } from "gt-react";
import { ArrowUpRightIcon, MonitorUpIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { m, type MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import {
  canMoveThreadsAtom,
  dismissedThreadHandoffsAtom,
  openThreadHandoffDialog,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type HandoffShell = Pick<EnvironmentThreadShell, "environmentId" | "id" | "handoff">;

/** Why the composer is closed while a thread moves away, or null when it is open. */
export function threadHandoffSendBlockReason(
  shell: Pick<EnvironmentThreadShell, "handoff"> | null | undefined,
  resolve: MessageResolver = m,
): string | null {
  const handoff = shell?.handoff;
  if (!threadHandoffClosesComposer(handoff)) return null;
  return handoff.state === "departing"
    ? resolve(msg("Moving to {machine}", { machine: handoff.label }))
    : resolve(msg("Continues on {machine}", { machine: handoff.label }));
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

/**
 * An agent's ask to move the thread: the user picks the machine, which starts on the agent's
 * suggestion, and moves it or declines.
 */
function ProposedMoveActions({
  shell,
  suggested,
}: {
  readonly shell: HandoffShell;
  readonly suggested: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: shell.environmentId,
      input: { threadId: shell.id },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [busy, setBusy] = useState(false);
  const options = targets.data?.options ?? [];
  const chosen = defaultHandoffTarget(options, picked ?? suggested);
  const answer = (
    title: string,
    send: () => ReturnType<typeof start> | ReturnType<typeof cancel>,
  ) => {
    setBusy(true);
    void send().then((result) => {
      setBusy(false);
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          ...(error instanceof Error ? { description: error.message } : {}),
        }),
      );
    });
  };
  return (
    <>
      <Select
        value={chosen?.environmentId ?? null}
        disabled={busy || options.length === 0}
        onValueChange={(value) => {
          if (value) setPicked(value);
        }}
      >
        <SelectTrigger size="xs" aria-label={gt("Machine to continue on")}>
          <SelectValue>
            {chosen?.label ??
              (targets.data === null && targets.error === null
                ? gt("Asking linked machines…")
                : gt("Choose a machine"))}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {options.map((option) => (
            <SelectItem
              key={option.environmentId}
              value={option.environmentId}
              disabled={option.reason !== null}
            >
              {option.reason === null ? option.label : `${option.label}: ${option.reason}`}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <Button
        size="xs"
        disabled={busy || chosen === undefined}
        onClick={() => {
          if (chosen === undefined) return;
          answer(gt("Could not move the thread to {machine}", { machine: chosen.label }), () =>
            start({
              environmentId: shell.environmentId,
              input: { threadId: shell.id, environmentId: chosen.environmentId },
            }),
          );
        }}
      >
        {gt("Move")}
      </Button>
      <Button
        size="xs"
        variant="ghost"
        disabled={busy}
        onClick={() =>
          answer(gt("Could not cancel the move"), () =>
            cancel({ environmentId: shell.environmentId, input: { threadId: shell.id } }),
          )
        }
      >
        {gt("Not now")}
      </Button>
    </>
  );
}

/**
 * The notice for a thread's move to a linked machine: asked for by its agent (with the machine
 * to pick), waiting (with a way to keep it here),
 * under way, moved (with a way to open it there), or failed (with a way to try again).
 */
export function useThreadHandoffBannerItem(
  shell: HandoffShell | null | undefined,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const navigate = useNavigate();
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const [cancelling, setCancelling] = useState(false);
  const connected = useConnectedEnvironmentIds();
  const dismissed = useAtomValue(dismissedThreadHandoffsAtom);
  const canMove = useAtomValue(
    canMoveThreadsAtom(shell?.environmentId ?? ("" as HandoffShell["environmentId"])),
  );
  const handoff = shell?.handoff ?? null;
  if (shell == null || handoff === null) return null;
  const id = `thread-handoff:${shell.id}:${handoff.handoffId}:${handoff.state}`;
  const icon = <MonitorUpIcon />;
  if (handoff.state === "proposed") {
    return {
      id,
      variant: "info",
      icon,
      title: gt("The agent asks to move this thread to another machine"),
      description: gt(
        "It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.",
      ),
      ...(canMove
        ? { actions: <ProposedMoveActions shell={shell} suggested={handoff.environmentId} /> }
        : {}),
    };
  }
  const machine = handoff.label;
  switch (handoff.state) {
    case "pending":
      return {
        id,
        variant: "info",
        icon,
        title: gt("Moving to {machine} when this turn ends", { machine }),
        description: gt("Sending a message keeps it here instead."),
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
                    title: gt("Could not cancel the move"),
                    ...(error instanceof Error ? { description: error.message } : {}),
                  }),
                );
              });
            }}
          >
            {gt("Keep it here")}
          </Button>
        ),
      };
    case "departing":
      return { id, variant: "info", icon, title: gt("Moving to {machine}…", { machine }) };
    case "departed": {
      const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
      return {
        id,
        variant: "info",
        icon,
        title: gt("This thread continues on {machine}", { machine }),
        description: gt("This copy is read-only."),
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
            {gt("Open on {machine}", { machine })}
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
        title: gt("Could not move to {machine}", { machine }),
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
                  {gt("Try again")}
                </Button>
              ),
            }
          : {}),
        dismissLabel: gt("Dismiss"),
        onDismiss: () =>
          appAtomRegistry.set(
            dismissedThreadHandoffsAtom,
            new Set([...dismissed, handoff.handoffId]),
          ),
      };
  }
}
