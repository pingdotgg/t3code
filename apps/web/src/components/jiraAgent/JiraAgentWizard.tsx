import { useAtomValue } from "@effect/atom-react";
import {
  JIRA_AGENT_WIZARD_STEPS,
  jiraAgentBlockedText,
  jiraAgentWizardStepDone,
  jiraAgentWizardStepLabel,
} from "@t3tools/client-runtime/jira-agent/presentation";
import type { EnvironmentId, JiraAgentStatus, JiraAgentWizardStep } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { jiraAgentEnvironment, useJiraAgentStatus } from "../../state/jiraAgent";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Skeleton } from "../ui/skeleton";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { WizardAccountStep } from "./WizardAccountStep";
import { WizardRouteStep } from "./WizardRouteStep";
import { WizardTestStep } from "./WizardTestStep";
import { WizardWebhookStep } from "./WizardWebhookStep";
import {
  findJiraAgentAccount,
  JiraPublicUrlNotice,
  type JiraAgentAccountRef,
} from "./jiraAgentShared";

export function JiraAgentWizard({
  environmentId,
  initialStep,
  initialAccount,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly initialStep: JiraAgentWizardStep | null;
  readonly initialAccount: { readonly ref: JiraAgentAccountRef } | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useJiraAgentStatus(environmentId);
  const status = query.data;
  const canEdit = useAtomValue(jiraAgentEnvironment.selectAccount.permissionAtom(environmentId));
  const [picked, setPicked] = useState<JiraAgentWizardStep | null>(initialStep);
  const [account, setAccount] = useState<{ readonly ref: JiraAgentAccountRef } | null>(
    initialAccount,
  );
  const [testStarted, setTestStarted] = useState(false);
  // Pin the resume step once: following it live would jump past a step the moment its data saves.
  if (picked === null && status) setPicked(status.resumeStep);
  const step = picked ?? status?.resumeStep ?? "account";
  const stepIndex = JIRA_AGENT_WIZARD_STEPS.indexOf(step);
  const blocked = status?.state === "blocked";
  const last = stepIndex === JIRA_AGENT_WIZARD_STEPS.length - 1;
  const accountRef = account !== null ? account.ref : defaultAccount(status);
  const stepDone = status !== null && wizardStepDone(status, step, accountRef);
  const nextHint = (() => {
    if (status === null || blocked || stepDone) return null;
    switch (step) {
      case "account":
        return gt`Choose and save an account first.`;
      case "routes":
        return gt`Allow at least one project first.`;
      case "webhook":
      case "test":
        return null;
    }
  })();

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <WizardPopup size="wide">
        <WizardHeader
          title={gt`Set up the Jira agent`}
          description={gt`Let people assign, label or comment on Jira issues to hand work to J4 and watch it there.`}
        >
          <WizardSteps
            steps={JIRA_AGENT_WIZARD_STEPS.map((id) => jiraAgentWizardStepLabel(id, m))}
            currentStep={stepIndex}
            onStepChange={(index) => setPicked(JIRA_AGENT_WIZARD_STEPS[index] ?? step)}
            isStepDisabled={() => status === null || blocked}
          />
        </WizardHeader>
        <WizardPanel>
          {status === null ? (
            query.error ? (
              <p className="text-sm text-destructive">{query.error}</p>
            ) : (
              <Skeleton className="h-40 w-full" />
            )
          ) : blocked ? (
            <p role="alert" className="text-sm text-destructive">
              {jiraAgentBlockedText(status, m)}
            </p>
          ) : (
            <>
              {canEdit ? null : (
                <p className="mb-3 text-xs text-muted-foreground">
                  <T>This connection can't change settings, so the setup is read-only.</T>
                </p>
              )}
              {/* Read-only for clients without settings access; the server checks again. */}
              <fieldset disabled={!canEdit} className="m-0 min-w-0 space-y-3 border-0 p-0">
                {step === "webhook" ? null : (
                  <JiraPublicUrlNotice environmentId={environmentId} status={status} />
                )}
                <StepBody
                  step={step}
                  environmentId={environmentId}
                  status={status}
                  accountRef={accountRef}
                  onAccountSelected={(ref) => setAccount({ ref })}
                  testStarted={testStarted}
                  onTestStarted={() => setTestStarted(true)}
                  onClose={onClose}
                />
              </fieldset>
            </>
          )}
        </WizardPanel>
        <WizardFooter
          leading={
            nextHint === null ? undefined : (
              <span className="self-center text-xs text-muted-foreground">{nextHint}</span>
            )
          }
        >
          <Button
            variant="outline"
            disabled={stepIndex === 0}
            onClick={() => setPicked(JIRA_AGENT_WIZARD_STEPS[stepIndex - 1] ?? step)}
          >
            <T>Back</T>
          </Button>
          {last ? (
            <Button onClick={onClose}>
              <T>Done</T>
            </Button>
          ) : (
            <Button
              disabled={status === null || blocked || !stepDone}
              onClick={() => setPicked(JIRA_AGENT_WIZARD_STEPS[stepIndex + 1] ?? step)}
            >
              <T>Next</T>
            </Button>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

/** The agent account the steps act on until one is picked: the first one already set up. */
function defaultAccount(
  status: JiraAgentStatus | null | undefined,
): JiraAgentAccountRef | undefined {
  return status?.accounts[0]?.accountId;
}

/** Steps work on one agent account; the webhook is optional (skipping means polling only). */
function wizardStepDone(
  status: JiraAgentStatus,
  step: JiraAgentWizardStep,
  accountRef: JiraAgentAccountRef | undefined,
): boolean {
  const account = accountRef === undefined ? undefined : findJiraAgentAccount(status, accountRef);
  switch (step) {
    case "account":
      return account?.status === "connected";
    case "webhook":
      return account !== undefined;
    case "routes":
      return status.routes.some((route) => route.enabled && route.accountId === accountRef);
    case "test":
      return jiraAgentWizardStepDone(status, "test");
  }
}

function StepBody({
  step,
  environmentId,
  status,
  accountRef,
  onAccountSelected,
  testStarted,
  onTestStarted,
  onClose,
}: {
  readonly step: JiraAgentWizardStep;
  readonly environmentId: EnvironmentId;
  readonly status: JiraAgentStatus;
  readonly accountRef: JiraAgentAccountRef | undefined;
  readonly onAccountSelected: (ref: JiraAgentAccountRef) => void;
  readonly testStarted: boolean;
  readonly onTestStarted: () => void;
  readonly onClose: () => void;
}) {
  switch (step) {
    case "account":
      return (
        <WizardAccountStep
          environmentId={environmentId}
          status={status}
          accountRef={accountRef}
          onSelected={onAccountSelected}
        />
      );
    case "webhook":
      return (
        <WizardWebhookStep environmentId={environmentId} status={status} accountRef={accountRef} />
      );
    case "routes":
      return (
        <WizardRouteStep environmentId={environmentId} status={status} accountRef={accountRef} />
      );
    case "test":
      return (
        <WizardTestStep
          environmentId={environmentId}
          status={status}
          accountRef={accountRef}
          started={testStarted}
          onStarted={onTestStarted}
          onNavigate={onClose}
        />
      );
  }
}
