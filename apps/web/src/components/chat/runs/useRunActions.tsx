import { closePairRequestText, type RunStatus } from "@t3tools/client-runtime/runs/presentation";
import type { EnvironmentId, PluginRun, PluginRunRole, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useId, useState, type ReactNode } from "react";

import { cliSessionRefusal } from "~/components/cliSession.logic";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { randomUUID } from "~/lib/utils";
import { takeOverCliSession } from "~/rpc/cliSessions";
import { runsAtoms } from "~/rpc/runs";
import { useEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { Label } from "../../ui/label";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import {
  commandForEnvironment,
  runCommandOutcome,
  runMenuEntries,
  type RunMenuAction,
} from "./runView.logic";
import { useRunSteeringReady, useRunTakeOverAvailable } from "./useRunStatus";

type CloseDialogState = {
  readonly kind: "close";
  readonly slug: string;
  readonly reason: string;
  readonly pending: boolean;
  readonly error: string | null;
  // Kept after an unknown outcome so trying again reuses the request id and cannot send twice.
  readonly attempt: { readonly requestId: string; readonly text: string } | null;
};

type TakeOverDialogState = {
  readonly kind: "take-over";
  readonly role: PluginRunRole;
  readonly threadId: ThreadId;
  readonly pending: boolean;
  readonly error: string | null;
};

type DialogState = CloseDialogState | TakeOverDialogState;

/**
 * @public
 * Without a run it offers nothing and subscribes to no run state.
 */
export function useRunActions(input: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun | null;
  readonly status: RunStatus | null;
}): {
  readonly entries: ReadonlyArray<{
    readonly id: RunMenuAction;
    readonly label: string;
    readonly disabled: boolean;
  }>;
  readonly perform: (id: RunMenuAction) => void;
  readonly dialogs: ReactNode;
} {
  const { environmentId, run, status } = input;
  const gt = useGT();
  const m = useMessages();
  const environment = useEnvironment(run === null ? null : environmentId);
  const environmentLabel = environment?.label ?? environmentId;
  const steering = useRunSteeringReady(run === null ? null : environmentId);
  const driverTakeOver = useRunTakeOverAvailable(environmentId, run?.roles.driver.threadId ?? null);
  const supervisorTakeOver = useRunTakeOverAvailable(
    environmentId,
    run?.roles.supervisor.threadId ?? null,
  );
  const sendRunMessage = useAtomCommand(runsAtoms.sendRunMessage, { reportFailure: false });
  const takeOver = useAtomCommand(takeOverCliSession, { reportFailure: false });
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const reasonId = useId();

  const labels: Record<RunMenuAction, string> = {
    "open-driver-terminal": gt("Open driver in terminal"),
    "open-supervisor-terminal": gt("Open supervisor in terminal"),
    "close-pair": gt("Close pair…"),
    "take-over-driver": gt("Take over driver…"),
    "take-over-supervisor": gt("Take over supervisor…"),
  };
  const entries =
    run === null || status === null
      ? []
      : runMenuEntries(run, status, {
          takeOver: { driver: driverTakeOver, supervisor: supervisorTakeOver },
          steering,
        }).map((entry) => ({ ...entry, label: labels[entry.id] }));

  const openInTerminal = async (role: PluginRunRole) => {
    const attachCommand = run?.roles[role].attachCommand ?? null;
    if (attachCommand === null) return;
    const { command, runsOnThisMachine } =
      environment === null
        ? { command: attachCommand, runsOnThisMachine: false }
        : commandForEnvironment(attachCommand, environment.entry);
    const copied = await writeTextToClipboard(command, "command").then(
      () => true,
      () => false,
    );
    toastManager.add({
      type: copied ? "success" : "info",
      title: copied
        ? runsOnThisMachine
          ? gt("Copied the attach command")
          : gt("Copied · run it on {environment}", { environment: environmentLabel })
        : runsOnThisMachine
          ? gt("Run this in a terminal")
          : gt("Run this in a terminal on {environment}", { environment: environmentLabel }),
      description: command,
    });
  };

  const openTakeOver = (role: PluginRunRole) => {
    const threadId = run?.roles[role].threadId ?? null;
    if (threadId === null) return;
    setDialog({ kind: "take-over", role, threadId, pending: false, error: null });
  };

  const perform = (id: RunMenuAction) => {
    if (entries.find((entry) => entry.id === id)?.disabled !== false) return;
    switch (id) {
      case "open-driver-terminal":
        void openInTerminal("driver");
        return;
      case "open-supervisor-terminal":
        void openInTerminal("supervisor");
        return;
      case "close-pair":
        if (run === null) return;
        setDialog({
          kind: "close",
          slug: run.slug,
          reason: "",
          pending: false,
          error: null,
          attempt: null,
        });
        return;
      case "take-over-driver":
        openTakeOver("driver");
        return;
      case "take-over-supervisor":
        openTakeOver("supervisor");
        return;
    }
  };

  const sendCloseRequest = async (current: CloseDialogState) => {
    const reason = current.reason.trim();
    const text = closePairRequestText(reason === "" ? null : reason);
    const requestId =
      current.attempt !== null && current.attempt.text === text
        ? current.attempt.requestId
        : randomUUID();
    setDialog({ ...current, pending: true, error: null });
    const result = await sendRunMessage({
      environmentId,
      input: { slug: current.slug, to: "supervisor", text, clientRequestId: requestId },
    });
    const outcome = runCommandOutcome(result);
    if (outcome.kind === "done") {
      setDialog(null);
      toastManager.add({ type: "success", title: gt("Close request sent to the supervisor") });
      return;
    }
    setDialog((latest) =>
      latest?.kind !== "close"
        ? latest
        : {
            ...latest,
            pending: false,
            error:
              outcome.kind === "refused"
                ? outcome.error.message
                : gt(
                    "Couldn't confirm the close request was sent. Check the sent messages, or try again; it won't be sent twice.",
                  ),
            attempt: outcome.kind === "unknown" ? { requestId, text } : null,
          },
    );
  };

  const confirmTakeOver = async (current: TakeOverDialogState) => {
    setDialog({ ...current, pending: true, error: null });
    const result = await takeOver({ environmentId, input: { threadId: current.threadId } });
    const outcome = runCommandOutcome(result);
    if (outcome.kind === "done") {
      setDialog(null);
      toastManager.add({
        type: "success",
        title:
          current.role === "driver" ? gt("Took over the driver") : gt("Took over the supervisor"),
      });
      return;
    }
    const refusal = outcome.kind === "refused" ? cliSessionRefusal(outcome.error) : null;
    setDialog((latest) =>
      latest?.kind !== "take-over"
        ? latest
        : {
            ...latest,
            pending: false,
            error:
              refusal !== null
                ? m(refusal)
                : outcome.kind === "refused"
                  ? outcome.error.message
                  : gt(
                      "Couldn't confirm the take-over. Check whether the session still runs in its terminal, or try again.",
                    ),
          },
    );
  };

  const closeDialog = (open: boolean) => {
    if (!open) setDialog((latest) => (latest?.pending ? latest : null));
  };

  const closeState = dialog?.kind === "close" ? dialog : null;
  const takeOverState = dialog?.kind === "take-over" ? dialog : null;

  const dialogs = (
    <>
      <AlertDialog open={closeState !== null} onOpenChange={closeDialog}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt("Close this pair?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt(
                "This asks the supervisor to close the pair; dispatch lets only the supervisor close it. Both threads stay here to read.",
              )}
            </AlertDialogDescription>
            <div className="mt-2 flex flex-col gap-1.5">
              <Label htmlFor={reasonId}>{gt("Reason")}</Label>
              <Textarea
                id={reasonId}
                rows={2}
                value={closeState?.reason ?? ""}
                disabled={closeState?.pending === true}
                placeholder={gt("Optional. Sent to the supervisor with the request.")}
                onChange={(event) => {
                  const reason = event.target.value;
                  setDialog((latest) =>
                    latest?.kind === "close" ? { ...latest, reason } : latest,
                  );
                }}
              />
            </div>
            {closeState?.error ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {closeState.error}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" disabled={closeState?.pending === true} />}
            >
              {gt("Cancel")}
            </AlertDialogClose>
            <Button
              disabled={closeState === null || closeState.pending}
              onClick={() => {
                if (closeState !== null) void sendCloseRequest(closeState);
              }}
            >
              {closeState?.error ? gt("Try again") : gt("Send close request")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog open={takeOverState !== null} onOpenChange={closeDialog}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {takeOverState?.role === "supervisor"
                ? gt("Take over the supervisor?")
                : gt("Take over the driver?")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {takeOverState?.role === "supervisor"
                ? gt(
                    "This detaches the supervisor from its pair. The driver keeps going without check-ins or flags, and the session moves out of tmux into RuCode on {environment}. To steer without detaching, keep using the composer.",
                    { environment: environmentLabel },
                  )
                : gt(
                    "This detaches the driver from its pair. The supervisor stops steering it and check-ins stop counting its work, and the session moves out of tmux into RuCode on {environment}. To steer without detaching, keep using the composer.",
                    { environment: environmentLabel },
                  )}
            </AlertDialogDescription>
            {takeOverState?.error ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {takeOverState.error}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" disabled={takeOverState?.pending === true} />}
            >
              {gt("Cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={takeOverState === null || takeOverState.pending}
              onClick={() => {
                if (takeOverState !== null) void confirmTakeOver(takeOverState);
              }}
            >
              {takeOverState?.role === "supervisor"
                ? gt("Take over supervisor")
                : gt("Take over driver")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );

  return { entries, perform, dialogs: run === null ? null : dialogs };
}
