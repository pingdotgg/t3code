import {
  PROBLEM_REPORT_COPY,
  problemReportFailureMessage,
  problemReportRowState,
  problemReportSentMessage,
} from "@t3tools/client-runtime/problem-reports";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type DetectedProblem, PROBLEM_NOTE_MAX_CHARS } from "@t3tools/contracts/problemReports";
import { Link } from "@tanstack/react-router";
import { type M, msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { registerMenuAction } from "../../shortcuts/dispatcher";
import { useEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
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
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useProblemReportDialogStore } from "./problemReportDialogStore";

const WHAT_IS_SENT = msg(
  "The report sends your note, the app version, your operating system, and a filtered excerpt of the last 15 minutes of logs to TruSphere Work. It never includes messages, files, or keys.",
);

function describeDetected(problem: DetectedProblem, m: M): string {
  const crash = problem.crash;
  switch (problem.kind) {
    case "crash":
      return crash?.process === "main"
        ? m(msg("The Hub crashed."))
        : m(msg`A window crashed (${{ reason: crash?.reason ?? "unknown" }}).`);
    case "hang":
      return m(msg("A window stopped responding."));
    case "backend-exit":
      return m(msg("The Hub's server stopped unexpectedly and was restarted."));
    case "unclean-exit":
      return m(msg("The Hub didn't quit normally last time."));
    case "manual":
      return "";
  }
}

/** Offers problems the desktop detected while the primary server takes reports. */
async function offerPending(): Promise<void> {
  const bridge = window.desktopBridge;
  if (bridge?.listPendingProblems === undefined) return;
  const pending = await bridge.listPendingProblems().catch(() => []);
  const [newest] = pending;
  if (newest !== undefined) useProblemReportDialogStore.getState().openDetected(newest);
}

/** The "Report a problem" dialog, for a detected crash or one the person starts. Mount once. */
export function ProblemReportDialog() {
  const gt = useGT();
  const m = useMessages();
  const { open, reportId, detected, tandemOn, close, openManual } = useProblemReportDialogStore();
  const primaryId = usePrimaryEnvironmentId();
  // Tandem's timeline is on the machine it runs on.
  const target = useEnvironment(tandemOn ?? primaryId);
  const environmentId = target?.environmentId ?? null;
  const state = problemReportRowState(
    target?.serverConfig?.environment.capabilities.problemReports,
    target?.serverConfig?.settings.problemReportsEnabled === true,
  );
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the desktop's menu actions, an external event source.
  useEffect(() => {
    const disposers = [
      registerMenuAction("report-problem", openManual),
      registerMenuAction("problem-detected", () => {
        if (state === "ready") void offerPending();
      }),
    ];
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, [openManual, state]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the desktop's spool is outside React; offer what it kept once reports are on.
  useEffect(() => {
    if (state === "ready") void offerPending();
  }, [state]);

  const finish = () => {
    setNote("");
    setFailure(null);
    close();
  };

  const dismiss = () => {
    if (detected !== null) void window.desktopBridge?.dismissProblem?.(detected.id);
    finish();
  };

  const send = async () => {
    if (environmentId === null) return;
    setSending(true);
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.submitProblemReport,
      {
        environmentId,
        input: {
          reportId,
          note,
          detected,
          ...(tandemOn === null ? {} : { area: "tandem" as const }),
        },
      },
      { reportFailure: false },
    );
    setSending(false);
    if (result._tag === "Success") {
      if (detected !== null) void window.desktopBridge?.dismissProblem?.(detected.id);
      toastManager.add({
        type: "success",
        title: problemReportSentMessage(result.value, m),
        actionProps: {
          children: m(PROBLEM_REPORT_COPY.openItem),
          onClick: () => window.open(result.value.itemUrl, "_blank", "noopener"),
        },
      });
      finish();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setFailure(problemReportFailureMessage(squashAtomCommandFailure(result), m));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) finish();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {detected !== null ? (
              <T>The Hub hit a problem</T>
            ) : (
              m(
                tandemOn === null
                  ? PROBLEM_REPORT_COPY.reportTitle
                  : PROBLEM_REPORT_COPY.tandemReportTitle,
              )
            )}
          </DialogTitle>
          <DialogDescription>
            {detected === null ? null : `${describeDetected(detected, m)} `}
            {m(WHAT_IS_SENT)}
            {tandemOn === null ? null : ` ${m(PROBLEM_REPORT_COPY.tandemReportDescription)}`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {state === "ready" ? (
            <div className="space-y-2">
              <Textarea
                value={note}
                maxLength={PROBLEM_NOTE_MAX_CHARS}
                onChange={(event) => setNote(event.target.value)}
                placeholder={m(PROBLEM_REPORT_COPY.notePlaceholder)}
                aria-label={gt`What went wrong`}
                size="sm"
              />
              {failure === null ? null : (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {failure}
                </p>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {state === "off" ? (
                <>
                  {m(PROBLEM_REPORT_COPY.turnOnHint)}{" "}
                  <Link to="/settings/maintenance" hash="problem-reports" onClick={finish}>
                    <T>Open settings</T>
                  </Link>
                </>
              ) : (
                <T>This server can't send problem reports. Update The Hub to send one.</T>
              )}
            </p>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {detected === null ? (
            <Button variant="outline" size="sm" onClick={finish}>
              <T>Cancel</T>
            </Button>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={dismiss}>
                <T>Don't send</T>
              </Button>
              <Button variant="outline" size="sm" onClick={finish}>
                <T>Not now</T>
              </Button>
            </>
          )}
          <Button
            size="sm"
            disabled={state !== "ready" || sending || environmentId === null}
            onClick={() => void send()}
          >
            {m(PROBLEM_REPORT_COPY.send)}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
