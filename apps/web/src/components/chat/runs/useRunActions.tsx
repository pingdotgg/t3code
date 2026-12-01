import { useAtomValue } from "@effect/atom-react";
import type { RunStatus } from "@t3tools/client-runtime/runs/presentation";
import type { EnvironmentId, PluginRun, PluginRunRole, ThreadId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { useId, useState, type ReactNode } from "react";

import { cliSessionRefusal } from "~/components/cliSession.logic";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { takeOverCliSession } from "~/rpc/cliSessions";
import { useCloseInitiative } from "~/pluginCards/live/board/useCloseInitiative";
import {
  CloseInitiativeDialog,
  type CloseDialogTarget,
} from "~/pluginCards/live/board/CloseInitiativeDialog";
import { initiativeReadyToClose } from "~/pluginCards/live/board/closeInitiative.logic";
import { useLiveInitiative } from "~/pluginCards/live/liveAtoms";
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
import { Checkbox } from "../../ui/checkbox";
import { Label } from "../../ui/label";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import {
  abandonPairCommand,
  DROP_REASON_MAX_CHARS,
} from "../../../pluginCards/live/dropInitiative.logic";
import {
  closePairOutcome,
  commandForEnvironment,
  runCommandOutcome,
  runMenuEntries,
  type RunMenuAction,
} from "./runView.logic";
import { useRunTakeOverAvailable } from "./useRunStatus";

type CloseDialogState = {
  readonly kind: "close";
  readonly slug: string;
  // Set once dispatch refuses a plain close because work is unfinished.
  readonly abandon: boolean;
  readonly unfinished: string | null;
  readonly reason: string;
  readonly alsoCloseInitiative: boolean;
  readonly pending: boolean;
  readonly error: string | null;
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
  const canClosePair = useAtomValue(runsAtoms.closePair.permissionAtom(environmentId)) === true;
  const driverTakeOver = useRunTakeOverAvailable(environmentId, run?.roles.driver.threadId ?? null);
  const supervisorTakeOver = useRunTakeOverAvailable(
    environmentId,
    run?.roles.supervisor.threadId ?? null,
  );
  const closePair = useAtomCommand(runsAtoms.closePair, { reportFailure: false });
  const liveInitiative = useLiveInitiative(environmentId, run?.slug ?? "");
  const closeInitiative = useCloseInitiative(environmentId);
  const initiativeCloseOffered = run !== null && initiativeReadyToClose(liveInitiative);
  const [initiativeTarget, setInitiativeTarget] = useState<CloseDialogTarget | null>(null);
  const takeOver = useAtomCommand(takeOverCliSession, { reportFailure: false });
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const reasonId = useId();
  const alsoCloseId = useId();
  const alsoCloseHintId = useId();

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
          closePair: canClosePair,
        }).map((entry) => ({ ...entry, label: labels[entry.id] }));

  const openInTerminal = async (role: PluginRunRole) => {
    const attachCommand = run?.roles[role].attachCommand ?? null;
    if (attachCommand === null) return;
    const { command, runsOnThisMachine } =
      environment === null
        ? { command: attachCommand, runsOnThisMachine: false }
        : commandForEnvironment(attachCommand, environment.entry);
    const copied = await writeTextToClipboard(command, {
      target: "command",
      unavailableMessage: msg("Clipboard API is unavailable while copying command."),
      failureMessage: msg("Failed to copy command to the clipboard."),
    }).then(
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
          abandon: false,
          unfinished: null,
          reason: "",
          alsoCloseInitiative: false,
          pending: false,
          error: null,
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

  const copyCloseCommand = async (slug: string, reason: string) => {
    const closeCommand = reason === "" ? `dp pair close ${slug}` : abandonPairCommand(slug, reason);
    const { command, runsOnThisMachine } =
      environment === null
        ? { command: closeCommand, runsOnThisMachine: false }
        : commandForEnvironment(closeCommand, environment.entry);
    const copied = await writeTextToClipboard(command, {
      target: "command",
      unavailableMessage: msg("Clipboard API is unavailable while copying command."),
      failureMessage: msg("Failed to copy command to the clipboard."),
    }).then(
      () => true,
      () => false,
    );
    toastManager.add({
      type: "info",
      title: copied
        ? runsOnThisMachine
          ? gt("This dispatch is too old to close pairs from RuCode · copied the close command")
          : gt(
              "This dispatch is too old to close pairs from RuCode · copied the close command, for {environment}",
              { environment: environmentLabel },
            )
        : runsOnThisMachine
          ? gt("This dispatch is too old to close pairs from RuCode · run this in a terminal")
          : gt(
              "This dispatch is too old to close pairs from RuCode · run this in a terminal on {environment}",
              { environment: environmentLabel },
            ),
      description: command,
    });
  };

  const submitClose = async (current: CloseDialogState) => {
    const reason = current.reason.trim();
    if (current.abandon && reason === "") {
      setDialog({ ...current, error: gt("Say why you're abandoning it.") });
      return;
    }
    if (reason.length > DROP_REASON_MAX_CHARS) {
      setDialog({
        ...current,
        error: gt("Use {max} characters or fewer.", { max: DROP_REASON_MAX_CHARS }),
      });
      return;
    }
    const initiativeToClose: CloseDialogTarget | null =
      current.alsoCloseInitiative &&
      !current.abandon &&
      initiativeCloseOffered &&
      liveInitiative !== null
        ? {
            kind: "done",
            suggested: "unverified",
            slug: current.slug,
            title:
              liveInitiative.title !== null && liveInitiative.title !== ""
                ? liveInitiative.title
                : current.slug,
            checkout: liveInitiative.checkout ?? null,
            pairOpen: false,
            environmentLabel,
            interactive: true,
          }
        : null;
    setDialog({ ...current, pending: true, error: null });
    const result = await closePair({
      environmentId,
      input: {
        slug: current.slug,
        abandon: current.abandon,
        ...(reason === "" ? {} : { reason }),
      },
    });
    const outcome = closePairOutcome(result);
    switch (outcome.kind) {
      case "closed":
        setDialog(null);
        toastManager.add({ type: "success", title: gt("Closed the pair") });
        setInitiativeTarget(initiativeToClose);
        return;
      case "closing":
        setDialog(null);
        toastManager.add({
          type: "success",
          title: gt("Closing the pair"),
          description: gt("It finishes once the supervisor has cleaned up."),
        });
        setInitiativeTarget(initiativeToClose);
        return;
      case "dispatch-too-old":
        setDialog(null);
        void copyCloseCommand(current.slug, reason);
        return;
      case "incomplete":
      case "failed":
      case "unknown":
        setDialog((latest) =>
          latest?.kind !== "close"
            ? latest
            : outcome.kind === "incomplete"
              ? {
                  ...latest,
                  pending: false,
                  abandon: true,
                  alsoCloseInitiative: false,
                  unfinished: outcome.detail,
                  error: null,
                }
              : {
                  ...latest,
                  pending: false,
                  error:
                    outcome.kind === "failed"
                      ? outcome.message
                      : gt("Couldn't confirm the pair closed. Check the card, or try again."),
                },
        );
        return;
    }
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
      <CloseInitiativeDialog
        target={initiativeTarget}
        onOpenChange={(open) => {
          if (!open) setInitiativeTarget(null);
        }}
        submit={closeInitiative}
      />
      <AlertDialog open={closeState !== null} onOpenChange={closeDialog}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {closeState?.abandon ? gt("Abandon this pair?") : gt("Close this pair?")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {closeState?.abandon
                ? gt(
                    "Dispatch still lists unfinished work, so the pair can only be abandoned. That ends it without marking the work merged. Both threads stay here to read.",
                  )
                : gt("This closes the pair through dispatch. Both threads stay here to read.")}
            </AlertDialogDescription>
            {closeState?.unfinished ? (
              <p className="text-sm break-words text-muted-foreground">{closeState.unfinished}</p>
            ) : null}
            {closeState !== null && initiativeCloseOffered && !closeState.abandon ? (
              <div className="mt-2 flex flex-col gap-1">
                <Label htmlFor={alsoCloseId}>
                  <Checkbox
                    id={alsoCloseId}
                    aria-describedby={alsoCloseHintId}
                    checked={closeState.alsoCloseInitiative}
                    disabled={closeState.pending}
                    onCheckedChange={(checked) =>
                      setDialog((latest) =>
                        latest?.kind === "close"
                          ? { ...latest, alsoCloseInitiative: checked === true }
                          : latest,
                      )
                    }
                  />
                  {gt("Also close the initiative")}
                </Label>
                <p id={alsoCloseHintId} className="ps-6 text-xs text-muted-foreground">
                  {gt("The next step asks for the outcome. Closing an initiative can't be undone.")}
                </p>
              </div>
            ) : null}
            <div className="mt-2 flex flex-col gap-1.5">
              <Label htmlFor={reasonId}>{gt("Reason")}</Label>
              <Textarea
                id={reasonId}
                rows={2}
                value={closeState?.reason ?? ""}
                disabled={closeState?.pending === true}
                placeholder={
                  closeState?.abandon
                    ? gt("Required. Recorded with the pair.")
                    : gt("Optional. Recorded with the pair.")
                }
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
              variant={closeState?.abandon ? "destructive" : "default"}
              disabled={closeState === null || closeState.pending}
              onClick={() => {
                if (closeState !== null) void submitClose(closeState);
              }}
            >
              {closeState?.error
                ? gt("Try again")
                : closeState?.abandon
                  ? gt("Abandon pair")
                  : gt("Close pair")}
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
