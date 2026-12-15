import { useAtomValue } from "@effect/atom-react";
import { defaultHandoffTarget } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useUiTranslation } from "~/hooks/useUiTranslation";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEnvironmentMachines } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { threadHandoffDialog, threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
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
import {
  threadHasUnsentDraft,
  useComposerDraftStore,
  useThreadHasUnsentDraft,
} from "../../composerDraftStore";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ThreadHandoffDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

function ThreadHandoffDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const view = useOwnerWindow();
  const machines = useEnvironmentMachines();
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const hasDraft = useThreadHasUnsentDraft(threadRef);
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const options = targets.data?.options ?? [];
  const blockedReason = targets.data?.blockedReason ?? null;
  // A machine that stopped answering may answer again; offer a fresh probe.
  const hasUnreachable = options.some(
    (option) => option.reason !== null && !option.projectSelectionRequired,
  );
  const chosen = defaultHandoffTarget(options, picked);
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
    if (threadHasUnsentDraft(useComposerDraftStore.getState(), threadRef)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Send or discard the unsent draft before moving.`,
        }),
      );
      return;
    }
    onClose();
    void start({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: chosen.environmentId,
        ...(projectId === undefined ? {} : { projectId }),
      },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move the thread to ${{ machine: chosen.label }}`,
          ...(error instanceof Error ? { description: error.message } : {}),
        }),
      );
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
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {hasDraft ? (
            <p role="alert" className="text-destructive text-sm">
              {gt`Send or discard the unsent draft before moving.`}
            </p>
          ) : null}
          {blockedReason !== null ? (
            <p role="alert" className="text-destructive text-sm">
              {blockedReason}
            </p>
          ) : targets.data === null && targets.error === null ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" />
              <T>Asking linked machines…</T>
            </p>
          ) : targets.data === null ? (
            <div className="flex flex-col items-start gap-2">
              <p role="alert" className="text-destructive text-sm">
                {targets.error}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => targets.refresh()}
                disabled={targets.isPending}
              >
                {gt`Try again`}
              </Button>
            </div>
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
            <div className="flex flex-col gap-2">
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
                      disabled={option.reason !== null && !option.projectSelectionRequired}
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
                      {option.reason === null ? null : (
                        <span className="text-muted-foreground text-xs">{t(option.reason)}</span>
                      )}
                    </span>
                  </label>
                ))}
              </RadioGroup>
              {hasUnreachable ? (
                <div className="flex justify-end">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => targets.refresh()}
                    disabled={targets.isPending}
                  >
                    {gt`Try again`}
                  </Button>
                </div>
              ) : null}
            </div>
          )}
          {project.picker}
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
              hasDraft ||
              blockedReason !== null ||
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
