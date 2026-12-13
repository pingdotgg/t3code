import { useAtomValue } from "@effect/atom-react";
import {
  HANDOFF_LINK_DEFAULT_ACCESS,
  handoffActionLabel,
  handoffDestinations,
  handoffWorkState,
  type HandoffRequestItem,
} from "@t3tools/client-runtime/handoff-request";
import { linkBatchFailureLabel } from "@t3tools/client-runtime/link-batch";
import { linkHandoffMachine, threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type TurnItemId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { LinkIcon, MonitorUpIcon, RefreshCwIcon } from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";

import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentMachines } from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import { peerLinkEnvironment, useOtherMachines } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import type { LinkEnvironmentPrefill } from "../settings/LinkedEnvironmentsSettings";
import { LinkAccessPicker } from "../settings/LinkAccessPicker";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useHandoffProject } from "./useHandoffProject";

const LinkEnvironmentDialog = lazy(async () => ({
  default: (await import("../settings/LinkedEnvironmentsSettings")).LinkEnvironmentDialog,
}));

type HandoffFormProps = { readonly threadRef: ScopedThreadRef } & (
  | { readonly request: HandoffRequestItem; readonly onClose?: never; readonly isOpen?: never }
  | { readonly request?: never; readonly onClose: () => void; readonly isOpen: () => boolean }
);

/** An agent's request and the user's move dialog share the same picker and permissions. */
export function ThreadHandoffForm({ threadRef, request, onClose, isOpen }: HandoffFormProps) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const shell = useQuietThreadShell(threadRef);
  const handoff = shell?.handoff;
  const canMove = useAtomValue(canMoveThreadsAtom(environmentId));
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [pairing, setPairing] = useState<LinkEnvironmentPrefill | null>(null);
  const [submitting, setSubmitting] = useState<"linking" | "moving" | "declining" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);
  const { waiting, blockedReason } = handoffWorkState(
    shell,
    useAtomValue(threadHandoffEnvironment.canDeferAtom(environmentId)),
    request === undefined,
    m,
  );
  const wanted =
    picked ??
    request?.environmentId ??
    (handoff?.state === "failed" ? handoff.environmentId : null);
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }, wanted),
    m,
  );
  const options = targets.data?.options ?? [];
  const machines = useEnvironmentMachines();
  const candidates = useOtherMachines(environmentId);
  const {
    chosen,
    choices,
    needsLink,
    blocked,
    projectId: suggestedProject,
  } = handoffDestinations(
    options,
    canLink && targets.data !== null ? candidates : [],
    wanted,
    request,
    m,
  );
  const mayMint = useEnvironmentScope(needsLink?.environmentId ?? null, AuthAccessWriteScope);
  const toLink = mayMint ? needsLink : undefined;
  const target = toLink ?? (blocked ? undefined : chosen);
  const manualLink = toLink
    ? undefined
    : (needsLink ?? (chosen?.replaceLinkedAt ? chosen : undefined));
  const needsProject =
    suggestedProject === undefined &&
    (toLink !== undefined || chosen?.projectSelectionRequired === true);
  const disabled =
    submitting !== null || !canMove || !threadCanStartHandoff(handoff, shell?.linkOrigin);
  const project = useHandoffProject(
    shell,
    target?.environmentId,
    needsProject,
    disabled,
    chosen?.projectChoices,
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // A transport failure can contain the one-time code.
    reportFailure: false,
    reportDefect: false,
  });

  const select = (id: EnvironmentId) => {
    setPicked(id);
    setAccess(HANDOFF_LINK_DEFAULT_ACCESS);
    setError(null);
  };
  const fail = (message: string) => {
    if (!isOpen || isOpen()) {
      setError(message);
      return;
    }
    toastManager.add(stackedThreadToast({ type: "error", title: message }));
  };
  const answer = async (
    choice:
      | { turnItemId: TurnItemId }
      | { environmentId: EnvironmentId; projectId: ProjectId | undefined },
  ) => {
    if (inFlight.current || disabled || ("environmentId" in choice && blockedReason)) return;
    inFlight.current = true;
    setError(null);
    if ("environmentId" in choice && toLink) {
      setSubmitting("linking");
      const outcome = await linkHandoffMachine({
        environmentId,
        machine: toLink,
        expectedLinkedAt: chosen?.replaceLinkedAt ?? null,
        access,
        mint: mintPairingCodeOn,
        link,
      });
      if (outcome.kind !== "linked") {
        inFlight.current = false;
        setSubmitting(null);
        if (outcome.kind === "failed")
          fail(outcome.detail ?? linkBatchFailureLabel(outcome.failure, m));
        return;
      }
    }
    // The thread and its sidebar row show progress even when the move outlives this dialog.
    onClose?.();
    setSubmitting("turnItemId" in choice ? "declining" : "moving");
    const result =
      "turnItemId" in choice
        ? await cancel({ environmentId, input: { threadId, ...choice } })
        : await start({ environmentId, input: { threadId, ...choice, turnItemId: request?.id } });
    inFlight.current = false;
    setSubmitting(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      fail(failure instanceof Error ? failure.message : gt`The thread could not be moved.`);
    }
  };

  const move = (projectId?: ProjectId) => {
    if (target) void answer({ environmentId: target.environmentId, projectId });
  };

  const description = gt`Your chat and local changes move together. This copy becomes read-only.`;
  const previousError =
    handoff?.state === "failed" &&
    handoff.environmentId === wanted &&
    !blocked &&
    !blockedReason &&
    !submitting
      ? handoff.lastError
      : null;
  const issue = error ?? targets.error ?? previousError;
  const fields = (
    <>
      {choices.length > 0 ? (
        <RadioGroup
          aria-label={gt`Machine to continue on`}
          value={needsLink?.environmentId ?? chosen?.environmentId ?? ""}
          onValueChange={(value) => {
            const machine = choices.find((choice) => choice.environmentId === value);
            if (machine) select(machine.environmentId);
          }}
          disabled={disabled}
        >
          <div className="flex max-h-60 flex-col gap-0.5 overflow-y-auto">
            {choices.map((machine) => (
              <label
                key={machine.environmentId}
                className="flex min-w-0 shrink-0 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-accent/50 has-data-checked:bg-accent has-data-disabled:cursor-default"
              >
                <Radio value={machine.environmentId} />
                <EnvironmentMachineIcon
                  kind={machines.get(machine.environmentId) ?? "server"}
                  className="size-3.5 shrink-0 text-icon-muted"
                />
                <span className="min-w-0 truncate font-medium">{machine.label}</span>
                {"urls" in machine ? (
                  <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                    <T>Not linked yet</T>
                  </span>
                ) : null}
              </label>
            ))}
          </div>
        </RadioGroup>
      ) : targets.error === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          {targets.data === null ? gt`Loading machines…` : gt`This machine has no linked machines.`}
        </p>
      ) : null}
      {chosen?.reason && (blocked || needsProject) ? (
        <p className="text-xs wrap-anywhere text-muted-foreground">{chosen.reason}</p>
      ) : null}
      {toLink ? (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            {chosen?.replaceLinkedAt
              ? gt`Moving will replace the link to ${{ machine: toLink.label }} with the access you choose.`
              : gt`Linking lets agents here work on ${{ machine: toLink.label }}. You can revoke the link in Sharing & access.`}
          </p>
          <LinkAccessPicker value={access} onChange={setAccess} disabled={disabled} forWriting />
        </div>
      ) : null}
      {project.picker}
      {needsProject &&
      !project.projectId &&
      project.picker === null &&
      !project.clone &&
      !chosen?.reason ? (
        <p className="text-xs text-muted-foreground">
          <T>No project is available on this machine.</T>
        </p>
      ) : null}
      {issue ? (
        <p role="alert" className="text-xs text-destructive">
          {issue}
        </p>
      ) : !canMove ? (
        <p className="text-xs text-muted-foreground">
          <T>Only someone who can run agents on this machine can move it or decline.</T>
        </p>
      ) : blockedReason ? (
        <p className="text-xs text-muted-foreground">{blockedReason}</p>
      ) : waiting ? (
        <p className="text-xs text-muted-foreground">
          <T>The move will start when this turn and its subagents finish.</T>
        </p>
      ) : null}
      {pairing && canLink ? (
        <Suspense fallback={gt`Loading…`}>
          <LinkEnvironmentDialog
            open
            environmentId={environmentId}
            prefill={pairing}
            onLinkedForMove={select}
            onOpenChange={(open) => {
              if (!open) setPairing(null);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
  const actions = (
    <>
      <div className="me-auto flex flex-wrap items-center gap-2">
        {canLink && canMove ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={disabled}
            onClick={() =>
              setPairing({
                choice: manualLink?.environmentId ?? null,
                ...(manualLink && chosen?.replaceLinkedAt
                  ? {
                      replace: {
                        environmentId: manualLink.environmentId,
                        linkedAt: chosen.replaceLinkedAt,
                      },
                    }
                  : {}),
              })
            }
          >
            <LinkIcon />
            {manualLink
              ? chosen?.replaceLinkedAt
                ? gt`Link again`
                : gt({ context: "verb, links an environment" })`Link`
              : gt`Link another machine`}
          </Button>
        ) : null}
        {blocked || error || targets.error ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={disabled || targets.isPending}
            onClick={() => {
              setError(null);
              targets.refresh();
            }}
          >
            <RefreshCwIcon />
            <T>Refresh</T>
          </Button>
        ) : null}
      </div>
      {request ? (
        <Button
          size="sm"
          variant="ghost-muted"
          disabled={disabled}
          onClick={() => void answer({ turnItemId: request.id })}
        >
          <T>Not now</T>
        </Button>
      ) : (
        <Button variant="outline" size="sm" onClick={onClose}>
          {submitting ? <T>Hide</T> : <T>Cancel</T>}
        </Button>
      )}
      <Button
        size="sm"
        className="max-w-full"
        disabled={
          disabled ||
          blockedReason !== null ||
          !target ||
          chosen?.checking ||
          (needsProject && !project.projectId && !project.clone)
        }
        onClick={() => {
          if (project.clone) project.clone(move);
          else move(project.projectId ?? suggestedProject ?? chosen?.projectId ?? undefined);
        }}
      >
        <span className="truncate" aria-live="polite">
          {handoffActionLabel({ submitting, chosen, toLink, clone: Boolean(project.clone) }, m)}
        </span>
      </Button>
    </>
  );
  if (request) {
    return (
      <section
        data-v2-item-type={request.type}
        aria-label={gt`Move this thread`}
        className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
      >
        <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1">
          <MonitorUpIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
          <h3 className="min-w-0 flex-1 text-sm font-medium text-foreground">
            <T>Move this thread to another machine?</T>
          </h3>
        </div>
        <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5">
          <p className="min-w-0 px-1 text-xs text-muted-foreground">{description}</p>
          {fields}
          <div className="flex flex-wrap items-center justify-end gap-1">{actions}</div>
        </div>
      </section>
    );
  }
  if (handoff && handoff.state !== "failed") return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Move thread`}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogPanel>{fields}</DialogPanel>
        <DialogFooter variant="bare">{actions}</DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
