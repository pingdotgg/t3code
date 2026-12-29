import { machineSwitchDraftBlocker } from "@t3tools/client-runtime/secret-request";
import { useComposerDraftStore } from "~/composerDraftStore";
import { handoffDestinations, waitingMoveBlocker } from "@t3tools/client-runtime/connection";
import { useAtomValue } from "@effect/atom-react";
import {
  defaultHandoffTarget,
  threadMoveWaitsForWork,
} from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell, useThreadShell } from "~/state/entities";
import {
  readConnectedEnvironmentIds,
  useConnectedEnvironmentIds,
  useEnvironmentLabel,
  useEnvironmentMachines,
} from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import {
  promptableEnvironmentIdsAtom,
  threadHandoffDialog,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { ConnectionSummaryLine, EnvironmentConnectionStatus } from "../EnvironmentConnectionStatus";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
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
import { Spinner } from "../ui/spinner";
import { useHandoffProject } from "./useHandoffProject";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ThreadHandoffDialog
        threadRef={request.threadRef}
        waitForPrompt={request.options?.waitForPrompt}
        preferred={request.options?.preferred}
        onClose={close}
      />
    </DialogWindow>
  );
}

function StillWorking() {
  return <T>This thread is still working. Stop it or let it finish, then move it.</T>;
}

function ThreadHandoffDialog({
  threadRef,
  waitForPrompt,
  preferred,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly waitForPrompt: true | undefined;
  readonly preferred: EnvironmentId | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const view = useOwnerWindow();
  const machines = useEnvironmentMachines();
  const hostLabel = useEnvironmentLabel(threadRef.environmentId);
  const shell = useThreadShell(threadRef);
  const waitsForWork = shell !== null && threadMoveWaitsForWork(shell);
  const draftBlocker = useComposerDraftStore((store) =>
    waitForPrompt
      ? machineSwitchDraftBlocker(store.getComposerDraft(threadRef)?.prompt ?? "", m)
      : null,
  );
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const connected = useConnectedEnvironmentIds();
  const promptable = useAtomValue(promptableEnvironmentIdsAtom);
  const options = handoffDestinations(
    targets.data?.options ?? [],
    connected,
    hostLabel,
    waitForPrompt,
    promptable,
    m,
  );
  const chosen =
    picked === null
      ? defaultHandoffTarget(options, preferred)
      : options.find((option) => option.environmentId === picked && option.movable);
  // Once offered, a retried machine stays the pick: losing it must not aim the button elsewhere.
  if (picked === null && preferred !== undefined && chosen?.environmentId === preferred) {
    setPicked(preferred);
  }
  const needsProject = chosen?.projectSelectionRequired === true;
  const project = useHandoffProject(
    threadRef,
    chosen?.environmentId,
    needsProject,
    false,
    chosen?.projectChoices,
  );

  // The move outlasts the dialog: the thread's own notice shows how it goes.
  const move = (projectId?: ProjectId) => {
    if (chosen === undefined) return;
    const fail = (description?: ReactNode) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move the thread to ${{ machine: chosen.label }}`,
          ...(description ? { description } : {}),
        }),
      );
    // Cloning the project there first can take minutes, so read both machines again now.
    const blocker = waitForPrompt
      ? (machineSwitchDraftBlocker(
          useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "",
          m,
        ) ??
        waitingMoveBlocker(
          chosen.environmentId,
          readConnectedEnvironmentIds(),
          appAtomRegistry.get(promptableEnvironmentIdsAtom),
          m,
        ))
      : null;
    if (blocker !== null) {
      fail(blocker);
      return;
    }
    const current = readThreadShell(threadRef);
    if (current !== null && threadMoveWaitsForWork(current)) {
      fail(<StillWorking />);
      return;
    }
    onClose();
    void start({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: chosen.environmentId,
        ...(projectId === undefined ? {} : { projectId }),
        ...(waitForPrompt ? { waitForPrompt } : {}),
      },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      fail(error instanceof Error ? error.message : undefined);
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Continue on another machine</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The thread moves with its conversation and its code, including commits you have not
              pushed and uncommitted changes. This copy becomes read-only.
            </T>
            {waitForPrompt ? <> {gt`It waits there for your next message.`}</> : null}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {hostLabel === null ? null : (
            <div className="mb-3 flex flex-col gap-0.5 text-sm">
              <span className="flex min-w-0 items-center gap-1.5 font-medium">
                <EnvironmentMachineIcon
                  kind={machines.get(threadRef.environmentId) ?? "server"}
                  className="size-3.5 shrink-0"
                />
                <span className="truncate">
                  <T>
                    Now on{" "}
                    <bdi>
                      <Var>{hostLabel}</Var>
                    </bdi>
                  </T>
                </span>
              </span>
              <EnvironmentConnectionStatus environmentId={threadRef.environmentId} />
            </div>
          )}
          {targets.data === null && targets.error === null ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" />
              <T>Asking linked machines…</T>
            </p>
          ) : targets.data === null ? (
            <p role="alert" className="text-destructive text-sm">
              {targets.error}
            </p>
          ) : options.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {gt`This machine has no linked machines.`}{" "}
              <Link
                to="/settings/connections"
                className="underline"
                onClick={() => {
                  if (view !== window) void window.desktopBridge?.revealWindow();
                  onClose();
                }}
              >
                {gt`Link one in Settings`}
              </Link>
            </p>
          ) : (
            <RadioGroup
              aria-label={gt`Machine to continue on`}
              value={chosen?.environmentId ?? ""}
              onValueChange={(value) => setPicked(value as EnvironmentId)}
            >
              {options.map((option) => (
                <label
                  key={option.environmentId}
                  className="flex items-start gap-2.5 text-sm has-data-disabled:text-muted-foreground"
                >
                  <Radio
                    className="mt-0.5"
                    value={option.environmentId}
                    disabled={!option.movable}
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5 font-medium">
                      <EnvironmentMachineIcon
                        kind={machines.get(option.environmentId) ?? "server"}
                        className="size-3.5 shrink-0"
                      />
                      <span className="truncate">
                        <Var>{option.label}</Var>
                      </span>
                    </span>
                    <ConnectionSummaryLine {...option.status} />
                  </span>
                </label>
              ))}
            </RadioGroup>
          )}
          {project.picker}
          {waitsForWork ? (
            <p role="status" className="mt-3 text-muted-foreground text-sm">
              <StillWorking />
            </p>
          ) : null}
          {draftBlocker !== null ? (
            <p role="alert" className="mt-3 text-destructive text-sm">
              {draftBlocker}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={() => {
              if (project.clone) project.clone(move);
              else move(project.projectId);
            }}
            disabled={
              !connected.includes(threadRef.environmentId) ||
              waitsForWork ||
              draftBlocker !== null ||
              chosen === undefined ||
              (needsProject && !project.projectId && !project.clone)
            }
          >
            {project.clone
              ? gt`Add project and move`
              : chosen === undefined
                ? gt`Move thread`
                : gt`Move to ${{ machine: chosen.label }}`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
