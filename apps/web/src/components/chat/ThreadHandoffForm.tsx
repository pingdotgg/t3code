import { useAtomValue } from "@effect/atom-react";
import {
  HANDOFF_LINK_DEFAULT_ACCESS,
  handoffAction,
  handoffCheck,
  type HandoffMachine,
  handoffMachine,
  handoffMachines,
  type HandoffRequestItem,
  linkForHandoff,
  watchForMessages,
} from "@t3tools/client-runtime/handoff-request";
import { threadMoveWaits } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useRef, useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { readThreadShell, useQuietThreadShell } from "~/state/entities";
import { useEnvironmentMachines } from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { LinkAccessPicker } from "../settings/LinkAccessPicker";
import { Button } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useHandoffProject } from "./useHandoffProject";

/** Picks the machine a thread moves to, linking it first when needed, and starts the move. */
export function ThreadHandoffForm(props: {
  readonly threadRef: ScopedThreadRef;
  /** The agent's ask this answers. */
  readonly request?: HandoffRequestItem;
  /** The machine a menu already named. */
  readonly target?: EnvironmentId | undefined;
  /** Set by a dialog, which closes as the move starts: the thread's own notice shows the rest. */
  readonly dialog?: { readonly isOpen: () => boolean; readonly close: () => void };
  /** The agent's ask is being declined, so nothing may start meanwhile. */
  readonly declining?: boolean;
  readonly children: (parts: {
    readonly fields: ReactNode;
    readonly submit: ReactNode;
    readonly submitting: boolean;
  }) => ReactNode;
}) {
  const { request, dialog } = props;
  const { environmentId, threadId } = props.threadRef;
  const gt = useGT();
  const m = useMessages();
  const view = useOwnerWindow();
  const kinds = useEnvironmentMachines();
  const shell = useQuietThreadShell(props.threadRef);
  const canMove = useAtomValue(canMoveThreadsAtom(environmentId));
  // Linking is changed on this thread's machine too, which this session may not be allowed to.
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);

  const linked = useEnvironmentQuery(threadHandoffEnvironment.linked({ environmentId, input: {} }));
  const known = useLinkableMachines(environmentId, true, false);
  const mayMint = useEnvironmentsWithScope(known, AuthAccessWriteScope);
  const machines = handoffMachines(
    linked.data?.links,
    known,
    (id) => mayLinkHere && mayMint.has(id),
  );
  const failedOn = shell?.handoff?.state === "failed" ? shell.handoff.environmentId : undefined;
  const chosen = handoffMachine(
    machines,
    picked ?? props.target ?? request?.environmentId ?? failedOn,
  );
  const checked = useEnvironmentQuery(
    chosen === undefined
      ? null
      : threadHandoffEnvironment.options({
          environmentId,
          input: { threadId, environmentId: chosen.environmentId },
        }),
  );
  const check = handoffCheck({ chosen, answer: checked.data, request });
  const disabled = submitting || props.declining === true || !canMove;
  const project = useHandoffProject(
    props.threadRef,
    chosen?.environmentId,
    check.needsProject,
    disabled,
    check.option?.projectChoices,
  );
  const action = handoffAction(
    {
      chosen,
      check,
      failed: checked.error !== null,
      project: {
        projectId: project.projectId,
        canClone: project.clone !== undefined,
        canPick: project.picker !== null,
      },
      waits: request === undefined && shell !== null && threadMoveWaits(shell),
    },
    m,
  );

  const begin = () => {
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
  };
  const stop = (message: string | null) => {
    inFlight.current = false;
    setSubmitting(false);
    setError(message);
  };

  const submit = async () => {
    if (chosen === undefined || inFlight.current) return;
    begin();
    const messaged = watchForMessages(() => readThreadShell(props.threadRef));
    // Closing the dialog while it linked or cloned is a change of mind.
    const stays = () => {
      if (dialog && !dialog.isOpen()) return true;
      const reason = messaged(m);
      if (reason !== null) stop(reason);
      return reason !== null;
    };
    if (chosen.toLink !== null) {
      const failure = await linkForHandoff(
        {
          machine: chosen.toLink,
          access,
          mint: mintPairingCodeOn,
          link: (input) => link({ environmentId, input }),
        },
        m,
      );
      if (failure !== null) {
        stop(failure);
        return;
      }
      linked.refresh();
      if (stays()) return;
    }
    if (project.clone) {
      stop(null);
      project.clone((projectId) => {
        if (!stays()) void move(chosen, projectId);
      });
    } else await move(chosen, action.projectId);
  };

  const move = async (chosen: HandoffMachine, projectId: ProjectId | undefined) => {
    begin();
    dialog?.close();
    const result = await start({
      environmentId,
      input: {
        threadId,
        environmentId: chosen.environmentId,
        projectId,
        turnItemId: request?.id,
      },
    });
    stop(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    const message = failure instanceof Error ? failure.message : null;
    if (!dialog) {
      setError(message ?? gt`The thread could not be moved.`);
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not move the thread to ${{ machine: chosen.label }}`,
        ...(message === null ? {} : { description: message }),
      }),
    );
  };

  const queryError = linked.data === null ? linked.error : checked.error;
  return props.children({
    submitting,
    fields: (
      <>
        {linked.data === null && linked.error === null ? (
          <p className="flex items-center gap-2 text-muted-foreground text-sm">
            <Spinner size="sm" />
            <T>Loading machines…</T>
          </p>
        ) : machines.length === 0 && linked.data !== null ? (
          <p className="text-muted-foreground text-sm">
            {gt`This machine has no linked machines.`}{" "}
            <Link
              to="/settings/connections"
              className="underline"
              onClick={() => {
                if (view !== window) void window.desktopBridge?.revealWindow();
                dialog?.close();
              }}
            >
              {gt`Link one in Settings`}
            </Link>
          </p>
        ) : (
          <RadioGroup
            aria-label={gt`Machine to continue on`}
            value={chosen?.environmentId ?? ""}
            disabled={disabled}
            onValueChange={(value) => {
              setPicked(value as EnvironmentId);
              setError(null);
            }}
          >
            {machines.map((machine) => (
              <label
                key={machine.environmentId}
                className="flex min-w-0 items-center gap-2.5 text-sm has-data-disabled:text-muted-foreground"
              >
                <Radio value={machine.environmentId} />
                <EnvironmentMachineIcon
                  kind={kinds.get(machine.environmentId) ?? "server"}
                  className="size-3.5 shrink-0"
                />
                <span dir="auto" className="min-w-0 truncate font-medium">
                  {machine.label}
                </span>
                {machine.toLink === null ? null : (
                  <span className="shrink-0 text-muted-foreground text-xs">
                    <T>Not linked yet</T>
                  </span>
                )}
              </label>
            ))}
          </RadioGroup>
        )}
        {chosen?.toLink ? (
          <LinkAccessPicker value={access} onChange={setAccess} disabled={disabled} forWriting />
        ) : null}
        {action.note === null ? null : (
          <p className="text-muted-foreground text-xs">{action.note}</p>
        )}
        {project.picker}
        {(error ?? queryError) !== null ? (
          <p role="alert" className="text-destructive text-xs">
            {error ?? queryError}
          </p>
        ) : !canMove ? (
          <p className="text-muted-foreground text-xs">
            <T>Only someone who can run agents on this machine can move it or decline.</T>
          </p>
        ) : null}
      </>
    ),
    submit: (
      <Button size="sm" disabled={disabled || !action.ready} onClick={() => void submit()}>
        {submitting && chosen?.toLink ? gt`Linking…` : action.label}
      </Button>
    ),
  });
}
