import {
  LINEAR_AGENT_RETURN_INSTALLED,
  LINEAR_AGENT_RETURN_PARAM,
  LINEAR_AGENT_WIZARD_STEPS,
  linearAgentBlockedText,
  linearAgentWizardStepDone,
  linearAgentWizardStepLabel,
} from "@t3tools/client-runtime/linear-agent/presentation";
import type { EnvironmentId, LinearAgentWizardStep } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useState } from "react";

import { linearAgentEnvironment, useLinearAgentStatus } from "../../state/linearAgent";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Skeleton } from "../ui/skeleton";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { WizardCreateAppStep } from "./WizardCreateAppStep";
import { WizardInstallStep } from "./WizardInstallStep";
import { WizardPublicUrlStep } from "./WizardPublicUrlStep";
import { WizardRouteStep } from "./WizardRouteStep";
import { WizardTestStep } from "./WizardTestStep";
import { LINEAR_AGENT_INSTALL_ENV_KEY, PublicUrlNotice } from "./linearAgentShared";
import { useLinearAgentWizardStore } from "./linearAgentWizardStore";

// Read before the router can rewrite the address: the install callback returns with this param.
const RETURNED_FROM_INSTALL =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get(LINEAR_AGENT_RETURN_PARAM) ===
    LINEAR_AGENT_RETURN_INSTALLED;
let returnPending = RETURNED_FROM_INSTALL;

/** Mounted once under the app root: the wizard opens from Settings, the palette and install returns. */
export function LinearAgentWizardHost() {
  const open = useLinearAgentWizardStore((state) => state.open);
  const closeWizard = useLinearAgentWizardStore((state) => state.closeWizard);
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reopens the wizard once after the browser returns from Linear's install page, an external navigation.
  useEffect(() => {
    if (!returnPending) return;
    const stored = window.sessionStorage.getItem(LINEAR_AGENT_INSTALL_ENV_KEY);
    const environmentId = (stored ?? localEnvironmentId) as EnvironmentId | null;
    if (environmentId === null) return;
    returnPending = false;
    window.sessionStorage.removeItem(LINEAR_AGENT_INSTALL_ENV_KEY);
    const url = new URL(window.location.href);
    url.searchParams.delete(LINEAR_AGENT_RETURN_PARAM);
    window.history.replaceState(window.history.state, "", url);
    useLinearAgentWizardStore.getState().openWizard(environmentId, "install");
  }, [localEnvironmentId]);

  if (open === null) return null;
  return (
    <LinearAgentWizard
      key={open.environmentId}
      environmentId={open.environmentId}
      initialStep={open.step}
      onClose={closeWizard}
    />
  );
}

function LinearAgentWizard({
  environmentId,
  initialStep,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly initialStep: LinearAgentWizardStep | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useLinearAgentStatus(environmentId);
  const status = query.data;
  const canEdit = useAtomValue(linearAgentEnvironment.saveApp.permissionAtom(environmentId));
  const [picked, setPicked] = useState<LinearAgentWizardStep | null>(initialStep);
  // Pin the resume step once: following it live would jump past a step the moment its data saves.
  if (picked === null && status) setPicked(status.resumeStep);
  const step = picked ?? status?.resumeStep ?? "public-url";
  const stepIndex = LINEAR_AGENT_WIZARD_STEPS.indexOf(step);
  const blocked = status?.state === "blocked";
  const last = stepIndex === LINEAR_AGENT_WIZARD_STEPS.length - 1;
  const stepDone = status !== null && linearAgentWizardStepDone(status, step);
  const nextHint = (() => {
    if (status === null || blocked || stepDone) return null;
    switch (step) {
      case "public-url":
        return gt`Check the URL first.`;
      case "create-app":
        return gt`Save the app's client ID and secrets first.`;
      case "install":
        return gt`Install the app in a workspace first.`;
      case "route":
        return gt`Allow at least one team first.`;
      case "test":
        return null;
    }
  })();

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <WizardPopup size="wide">
        <WizardHeader
          title={gt`Set up the Linear agent`}
          description={gt`Let people mention or assign J4 in Linear and watch it work there.`}
        >
          <WizardSteps
            steps={LINEAR_AGENT_WIZARD_STEPS.map((id) => linearAgentWizardStepLabel(id, m))}
            currentStep={stepIndex}
            onStepChange={(index) => setPicked(LINEAR_AGENT_WIZARD_STEPS[index] ?? step)}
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
              {linearAgentBlockedText(status, m)}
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
                <PublicUrlNotice environmentId={environmentId} status={status} />
                <StepBody
                  step={step}
                  environmentId={environmentId}
                  status={status}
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
            onClick={() => setPicked(LINEAR_AGENT_WIZARD_STEPS[stepIndex - 1] ?? step)}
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
              onClick={() => setPicked(LINEAR_AGENT_WIZARD_STEPS[stepIndex + 1] ?? step)}
            >
              <T>Next</T>
            </Button>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

function StepBody({
  step,
  environmentId,
  status,
  onClose,
}: {
  readonly step: LinearAgentWizardStep;
  readonly environmentId: EnvironmentId;
  readonly status: NonNullable<ReturnType<typeof useLinearAgentStatus>["data"]>;
  readonly onClose: () => void;
}) {
  switch (step) {
    case "public-url":
      return <WizardPublicUrlStep environmentId={environmentId} status={status} />;
    case "create-app":
      return <WizardCreateAppStep environmentId={environmentId} status={status} />;
    case "install":
      return <WizardInstallStep environmentId={environmentId} status={status} />;
    case "route":
      return <WizardRouteStep environmentId={environmentId} status={status} />;
    case "test":
      return <WizardTestStep environmentId={environmentId} status={status} onNavigate={onClose} />;
  }
}
