import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  jiraAgentTestStageLabel,
  jiraAgentTestStages,
} from "@t3tools/client-runtime/jira-agent/presentation";
import type { EnvironmentId, JiraAgentStatus } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, CircleDashedIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { jiraAgentEnvironment } from "../../state/jiraAgent";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Field, jiraAgentFailureText, type JiraAgentAccountRef } from "./jiraAgentShared";

export function WizardTestStep({
  environmentId,
  status,
  accountRef,
  started,
  onStarted,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: JiraAgentStatus;
  readonly accountRef: JiraAgentAccountRef | undefined;
  /** Held by the wizard, so the checks survive moving between steps but not reopening it. */
  readonly started: boolean;
  readonly onStarted: () => void;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const startTest = useAtomCommand(jiraAgentEnvironment.startTest, { reportFailure: false });
  const [issue, setIssue] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const test = status.test;
  const exampleProject = status.routes.find(
    (route) => route.enabled && route.accountId === accountRef,
  )?.projectKey;
  const waiting = started && !test.workStarted && test.error === null;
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

  const begin = async () => {
    if (accountRef === undefined) return;
    setBusy(true);
    setFailure(null);
    const result = await startTest({
      environmentId,
      input: {
        accountId: accountRef,
        ...(issue.trim() === "" ? {} : { issueKey: issue.trim() }),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(jiraAgentFailureText(result, gt`Could not start the test.`));
      return;
    }
    onStarted();
  };

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          Comment <code className="font-mono">/j4 hello</code> on an issue in a routed project, or
          assign one to the account. The steps below tick off as the event arrives.
        </T>
      </p>
      <Field label={gt`Issue`} hint={gt`Optional: check one issue now instead of waiting`}>
        <div className="flex items-center gap-2">
          <Input
            size="sm"
            className="min-w-0 flex-1"
            value={issue}
            placeholder={`${exampleProject ?? "PROJ"}-1`}
            aria-label={gt`Issue`}
            onChange={(event) => setIssue(event.target.value)}
            spellCheck={false}
          />
          <Button
            size="sm"
            disabled={busy || accountRef === undefined}
            onClick={() => void begin()}
          >
            {busy ? <Spinner className="size-3.5" /> : null}
            {started ? gt`Run again` : <T>Run test</T>}
          </Button>
        </div>
      </Field>
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      {waiting ? (
        <p className="flex items-center gap-2 text-muted-foreground" aria-live="polite">
          <Spinner className="size-3.5" />
          <T>Waiting for Jira…</T>
        </p>
      ) : null}
      {started ? (
        <ul className="space-y-1.5" aria-live="polite">
          {jiraAgentTestStages(test).map((stage) => (
            <li key={stage.id} className="flex items-center gap-2">
              {stage.done ? (
                <CheckIcon aria-hidden className="size-4 text-success-foreground" />
              ) : (
                <CircleDashedIcon aria-hidden className="size-4 text-muted-foreground" />
              )}
              <span className={stage.done ? "" : "text-muted-foreground"}>
                {jiraAgentTestStageLabel(stage.id, test, m)}
              </span>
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
    </div>
  );
}
