import { buildThreadRouteParams } from "~/threadRoutes";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, LinearAgentStatus } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckIcon, CircleDashedIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { linearAgentEnvironment } from "../../state/linearAgent";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Field, linearAgentFailureText } from "./linearAgentShared";

export type LinearAgentTestRequest = "issue" | "mention" | null;

export function WizardTestStep({
  environmentId,
  status,
  requested,
  onRequested,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
  /** Held by the wizard, so the checks survive moving between steps but not reopening it. */
  readonly requested: LinearAgentTestRequest;
  readonly onRequested: (request: Exclude<LinearAgentTestRequest, null>) => void;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const startTest = useAtomCommand(linearAgentEnvironment.startTest, { reportFailure: false });
  const connected = status.installs.filter((install) => install.status === "connected");
  const [organization, setOrganization] = useState<string | null>(null);
  const [issue, setIssue] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const organizationId = organization ?? connected[0]?.organizationId ?? null;
  const test = status.test;
  // The server keeps the last run's checks; show them only for a test started in this wizard.
  const started = requested !== null;
  const waiting = started && !test.webhookReceived && test.error === null;
  const runQuery = useEnvironmentQuery(
    !started || test.pipelineRunId === null
      ? null
      : serverEnvironment.pipelineRunLive({ environmentId, input: { runId: test.pipelineRunId } }),
  );
  const runThreadId = runQuery.data?.run.parentThreadId ?? null;
  const openThread = (threadId: NonNullable<typeof test.threadId>) => {
    onNavigate();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const run = async (identifier: string | null) => {
    if (organizationId === null) return;
    setBusy(true);
    setFailure(null);
    const result = await startTest({
      environmentId,
      input: {
        organizationId,
        ...(identifier === null || identifier.trim() === ""
          ? {}
          : { issueIdentifier: identifier.trim() }),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(linearAgentFailureText(result, gt`Could not start the test.`));
      return;
    }
    onRequested(identifier === null ? "mention" : "issue");
  };

  const ticks: ReadonlyArray<{ readonly done: boolean; readonly label: string }> = [
    { done: test.webhookReceived, label: gt`Webhook received` },
    { done: test.signatureOk, label: gt`Signature verified` },
    { done: test.thoughtPosted, label: gt`Reply posted in Linear` },
    { done: test.workLaunched, label: gt`Work started on this host` },
  ];

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          Send a real request through Linear and back. Give an issue in an allowed team, or mention
          the app on any issue yourself.
        </T>
      </p>
      {connected.length > 1 ? (
        <Field label={gt`Workspace`}>
          <Select
            value={organizationId ?? ""}
            onValueChange={(value) => value && setOrganization(value)}
          >
            <SelectTrigger size="sm">
              <SelectValue>
                {connected.find((install) => install.organizationId === organizationId)
                  ?.organizationName ?? gt`Choose a workspace`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {connected.map((install) => (
                <SelectItem key={install.organizationId} value={install.organizationId}>
                  {install.organizationName}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
      ) : null}
      <Field label={gt`Issue`} htmlFor="linear-agent-test-issue">
        <div className="flex items-center gap-2">
          <Input
            id="linear-agent-test-issue"
            size="sm"
            className="min-w-0 flex-1"
            value={issue}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example issue identifier
            placeholder="ENG-12"
            onChange={(event) => setIssue(event.target.value)}
            spellCheck={false}
          />
          <Button
            size="sm"
            disabled={busy || organizationId === null || issue.trim() === ""}
            onClick={() => void run(issue)}
          >
            {busy ? <Spinner className="size-3.5" /> : null}
            <T>Run test</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || organizationId === null}
            onClick={() => void run(null)}
          >
            <T>Wait for a mention</T>
          </Button>
        </div>
      </Field>
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      {waiting ? (
        <p className="flex items-center gap-2 text-muted-foreground" aria-live="polite">
          <Spinner className="size-3.5" />
          {requested === "mention" ? gt`Waiting for a mention…` : gt`Waiting for Linear…`}
        </p>
      ) : null}
      {started ? (
        <ul className="space-y-1.5" aria-live="polite">
          {ticks.map((tick) => (
            <li key={tick.label} className="flex items-center gap-2">
              {tick.done ? (
                <CheckIcon aria-hidden className="size-4 text-success-foreground" />
              ) : (
                <CircleDashedIcon aria-hidden className="size-4 text-muted-foreground" />
              )}
              <span className={tick.done ? "" : "text-muted-foreground"}>{tick.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {!started ? null : test.threadId !== null ? (
        <InlineButton onClick={() => openThread(test.threadId!)}>
          <T>Open the thread</T>
        </InlineButton>
      ) : runThreadId !== null ? (
        <InlineButton onClick={() => openThread(runThreadId)}>
          <T>Open the run</T>
        </InlineButton>
      ) : null}
      {started && test.error ? (
        <p role="alert" className="flex items-start gap-2 text-xs text-destructive">
          <XIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          {test.error}
        </p>
      ) : null}
      {status.webhookMaybeDisabled ? (
        <p className="text-xs text-warning-foreground">
          <T>Linear may have disabled the webhook. Re-enable it in the app's settings in Linear.</T>
        </p>
      ) : null}
    </div>
  );
}
