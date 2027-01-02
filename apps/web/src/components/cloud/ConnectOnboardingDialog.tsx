import { useAuth } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  AuthAccessWriteScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  CONNECT_ONBOARDING_OPT_OUT_STORAGE_KEY,
  ConnectOnboardingOptOutSchema,
  EMPTY_CONNECT_ONBOARDING_OPT_OUT_STATE,
} from "~/cloud/connectOnboarding";
import { isRestoredAccount } from "~/cloud/managedAuth";
import { useManagedTunnelUsage } from "~/cloud/managedRelayState";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { useCloudLinkController } from "~/cloud/useCloudLinkController";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useUpdatePrimarySettings } from "~/hooks/useSettings";
import { isHostedStaticApp } from "~/hostedPairing";
import {
  useEnvironments,
  usePrimaryEnvironment,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { usePrimaryManagedPolicy } from "~/state/managedPolicy";
import {
  environmentSession,
  readEnvironmentCanConfigureRelay,
  readEnvironmentScope,
  useEnvironmentCanConfigureRelay,
  useEnvironmentScope,
} from "~/state/session";
import {
  type T3ConnectAccountPageUrl,
  useT3ConnectAccountPage,
} from "../clerk/T3ConnectAccountPages";
import {
  CloudEnvironmentConnectRows,
  RemoteEnvironmentRowsSkeleton,
} from "./CloudEnvironmentConnectList";
import { TunnelLimitAlert } from "./TunnelUsage";
import { ManagedControl } from "../ManagedPolicy";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog } from "../ui/dialog";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { WizardSteps, WizardPopup, WizardHeader, WizardPanel, WizardFooter } from "../ui/wizard";

export function ConnectOnboardingDialog() {
  if (!hasCloudPublicConfig()) return null;

  return <ConfiguredConnectOnboardingDialog />;
}

type OnboardingStep = "publish" | "devices";

const EMPTY_SESSION_STATE_ATOM = Atom.make(AsyncResult.initial<AuthSessionState>());

function canPublishOnEnvironment(id: EnvironmentId | null): boolean {
  return (
    id !== null &&
    readEnvironmentScope(id, AuthRelayReadScope) &&
    readEnvironmentScope(id, AuthRelayWriteScope) &&
    readEnvironmentCanConfigureRelay(id)
  );
}

function ConfiguredConnectOnboardingDialog() {
  // Pending Clerk sessions must not look signed out or activation would look like a new sign-in.
  const { isLoaded, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const gt = useGT();
  const m = useMessages();
  const [optOutState, setOptOutState] = useLocalStorage(
    CONNECT_ONBOARDING_OPT_OUT_STORAGE_KEY,
    EMPTY_CONNECT_ONBOARDING_OPT_OUT_STATE,
    ConnectOnboardingOptOutSchema,
  );

  const { environments, isReady: environmentsReady } = useEnvironments();
  // The empty hosted home already adds account computers after sign-in.
  const homeScreenAddsComputers =
    isHostedStaticApp() && environmentsReady && environments.length === 0;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primarySessionState = useAtomValue(
    primaryEnvironmentId === null
      ? EMPTY_SESSION_STATE_ATOM
      : environmentSession.sessionStateAtom(primaryEnvironmentId),
  );
  const canConfigureRelay = useEnvironmentCanConfigureRelay(primaryEnvironmentId);
  // A policy that turns Connect off leaves nothing to publish; reaching other devices still works.
  const policy = usePrimaryManagedPolicy();
  const connectAllowed = managedCapabilityDenial(policy, "connect") === undefined;
  const deviceApprovalManaged =
    policy !== undefined && isManagedSettingPath(policy, "requireConnectDeviceApproval")
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : undefined;
  const canReadRelay = useEnvironmentScope(primaryEnvironmentId, AuthRelayReadScope);
  const canWriteRelay = useEnvironmentScope(primaryEnvironmentId, AuthRelayWriteScope);
  const canManageRelay = canReadRelay && canWriteRelay && canConfigureRelay && connectAllowed;
  const canRequireDeviceApproval = useEnvironmentScope(primaryEnvironmentId, AuthAccessWriteScope);
  const deviceApprovalRequired =
    usePrimaryEnvironment()?.serverConfig?.settings.requireConnectDeviceApproval === true;
  const updatePrimarySettings = useUpdatePrimarySettings();
  const sessionScopesKnown =
    primaryEnvironmentId === null ? environmentsReady : primarySessionState._tag !== "Initial";

  const controller = useCloudLinkController(primaryEnvironmentId);
  const accountPage = useT3ConnectAccountPage();
  const showPublishStep = canManageRelay && controller.linkState.target !== null;
  const steps: ReadonlyArray<OnboardingStep> = showPublishStep
    ? ["publish", "devices"]
    : ["devices"];

  const [requestedAccount, setRequestedAccount] = useState<string | null>(null);
  const [openForAccount, setOpenForAccount] = useState<string | null>(null);
  const [step, setStep] = useState<OnboardingStep>("devices");
  const [exposeEnvironment, setExposeEnvironment] = useState(true);
  const [publishAgentActivity, setPublishAgentActivity] = useState(true);
  const [requireDeviceApproval, setRequireDeviceApproval] = useState(false);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [prefilledFromLinkState, setPrefilledFromLinkState] = useState(false);
  // Start undefined so an existing account never looks like a fresh sign-in.
  const [observedAccount, setObservedAccount] = useState<string | null | undefined>(undefined);

  if (step === "publish" && sessionScopesKnown && !showPublishStep && !isApplying) {
    setStep("devices");
  }

  const optOutAccounts = optOutState.optOutAccounts;

  // A signed-in snapshot without userId is incomplete; recording signed-out would fake a fresh sign-in.
  if (isLoaded && !(isSignedIn && !userId)) {
    const nextAccount = isSignedIn && userId ? userId : null;
    if (nextAccount !== observedAccount) {
      setObservedAccount(nextAccount);
      if (
        observedAccount !== undefined &&
        nextAccount !== null &&
        !isRestoredAccount(nextAccount)
      ) {
        setRequestedAccount(nextAccount);
      }
    }
  }

  if (openForAccount !== null && (!isSignedIn || userId !== openForAccount)) {
    setOpenForAccount(null);
  }
  if (requestedAccount !== null && (!isSignedIn || userId !== requestedAccount)) {
    setRequestedAccount(null);
  }

  // Wait for the publish target before opening; otherwise the wizard can freeze on devices before publish
  // becomes available.
  const publishStepDecided = !canManageRelay || controller.linkState.target !== null;

  if (requestedAccount !== null && openForAccount === null) {
    if (homeScreenAddsComputers || optOutAccounts.includes(requestedAccount)) {
      setRequestedAccount(null);
    } else if (sessionScopesKnown && publishStepDecided) {
      setRequestedAccount(null);
      setPrefilledFromLinkState(false);
      setExposeEnvironment(true);
      setPublishAgentActivity(true);
      setRequireDeviceApproval(false);
      setDontShowAgain(false);
      setStep(canManageRelay && controller.linkState.target !== null ? "publish" : "devices");
      setOpenForAccount(requestedAccount);
    }
  }

  const linkStateData = controller.linkState.data;
  if (openForAccount !== null && !prefilledFromLinkState && linkStateData !== null) {
    setPrefilledFromLinkState(true);
    if (
      linkStateData.linked &&
      linkStateData.linkRevoked !== true &&
      linkStateData.cloudUserId === openForAccount
    ) {
      setExposeEnvironment(linkStateData.managedTunnelActive ?? linkStateData.linked);
      setPublishAgentActivity(linkStateData.publishAgentActivity);
    }
  }

  const complete = () => {
    if (isApplying) return;
    const account = openForAccount;
    setOpenForAccount(null);
    if (account !== null && dontShowAgain) {
      setOptOutState((state) =>
        state.optOutAccounts.includes(account)
          ? state
          : { optOutAccounts: [...state.optOutAccounts, account] },
      );
    }
  };

  const applyPublishSelection = async () => {
    if (isApplying) return;
    // Onboarding only turns approval on; turning it off stays in Settings. Publishing waits
    // for the save, so a failed save cannot leave the machine reachable without approval.
    if (requireDeviceApproval && !deviceApprovalRequired) {
      setIsApplying(true);
      const saved = await new Promise<boolean>((resolve) =>
        updatePrimarySettings(
          { requireConnectDeviceApproval: true },
          { onSaved: () => resolve(true), onFailed: () => resolve(false) },
        ),
      );
      setIsApplying(false);
      if (!saved) return;
    }
    if (!canPublishOnEnvironment(primaryEnvironmentId)) {
      setStep("devices");
      return;
    }
    if (linkStateData === null || controller.linkState.error !== null) return;
    // Onboarding only enables links; both toggles off must preserve existing links.
    if (!exposeEnvironment && !publishAgentActivity) {
      setStep("devices");
      return;
    }
    setIsApplying(true);
    const ok = await controller.reconcileCloudState({
      managedTunnel: exposeEnvironment,
      publish: publishAgentActivity,
    });
    setIsApplying(false);
    if (!ok) return;
    toastManager.add({
      type: "success",
      title: gt`T3 Connect enabled`,
      description: exposeEnvironment
        ? gt`This environment is available to your other devices through T3 Connect.`
        : gt`This environment publishes agent activity to your mobile clients.`,
    });
    setStep("devices");
  };

  const openAccountPage = accountPage.open;
  // The account page is a Clerk modal, so close this dialog before it opens.
  const leaveForAccountPage = openAccountPage
    ? (page: T3ConnectAccountPageUrl) => {
        complete();
        openAccountPage(page);
      }
    : null;

  return (
    <Dialog
      open={openForAccount !== null}
      onOpenChange={(open) => {
        if (!open && !isApplying) complete();
      }}
    >
      <WizardPopup>
        <WizardHeader
          title={gt`Set up T3 Connect`}
          description={
            <T>
              Mesh your devices together. Publish this environment and connect the rest, all in one
              place.
            </T>
          }
        >
          {steps.length > 1 ? (
            <WizardSteps
              steps={steps.map((id) => m(STEP_LABELS[id]))}
              currentStep={steps.indexOf(step)}
              isStepDisabled={() => isApplying}
              onStepChange={(index) => {
                const next = steps[index];
                if (next === "publish" && !canPublishOnEnvironment(primaryEnvironmentId)) return;
                if (next) setStep(next);
              }}
            />
          ) : null}
        </WizardHeader>
        <WizardPanel>
          {step === "publish" ? (
            <PublishStep
              exposeEnvironment={exposeEnvironment}
              publishAgentActivity={publishAgentActivity}
              requireDeviceApproval={
                canRequireDeviceApproval ? requireDeviceApproval || deviceApprovalRequired : null
              }
              requireDeviceApprovalLocked={deviceApprovalRequired}
              requireDeviceApprovalManaged={deviceApprovalManaged}
              onRequireDeviceApprovalChange={setRequireDeviceApproval}
              disabled={isApplying || !canManageRelay || linkStateData === null}
              operationError={controller.operationError ?? controller.linkState.error}
              tunnelLimit={controller.tunnelLimit}
              onOpenAccountPage={leaveForAccountPage}
              onExposeEnvironmentChange={(enabled) => {
                if (canPublishOnEnvironment(primaryEnvironmentId)) setExposeEnvironment(enabled);
              }}
              onPublishAgentActivityChange={(enabled) => {
                if (canPublishOnEnvironment(primaryEnvironmentId)) setPublishAgentActivity(enabled);
              }}
            />
          ) : (
            <DevicesStep />
          )}
        </WizardPanel>
        <WizardFooter
          leading={
            <label className="flex cursor-pointer items-center gap-2 self-start text-xs text-muted-foreground sm:self-center">
              <Checkbox
                checked={dontShowAgain}
                onCheckedChange={(checked) => setDontShowAgain(checked === true)}
              />
              <T>Don&apos;t show this again</T>
            </label>
          }
        >
          {step === "publish" ? (
            <>
              <Button variant="ghost" disabled={isApplying} onClick={() => setStep("devices")}>
                <T>Not now</T>
              </Button>
              <Button
                disabled={isApplying || !canManageRelay || linkStateData === null}
                onClick={() => void applyPublishSelection()}
              >
                {isApplying ? gt`Enabling…` : gt`Continue`}
              </Button>
            </>
          ) : (
            <Button disabled={isApplying} onClick={complete}>
              <T>Done</T>
            </Button>
          )}
        </WizardFooter>
      </WizardPopup>
      {/* Base UI renders Root children while closed, so this keeps the account page mounted. */}
      {accountPage.portals}
    </Dialog>
  );
}

const STEP_LABELS: Record<OnboardingStep, string> = {
  publish: msg("Publish"),
  devices: msg("Connect devices"),
};

function PublishStep({
  exposeEnvironment,
  publishAgentActivity,
  requireDeviceApproval,
  requireDeviceApprovalLocked,
  requireDeviceApprovalManaged,
  onRequireDeviceApprovalChange,
  disabled,
  operationError,
  tunnelLimit,
  onOpenAccountPage,
  onExposeEnvironmentChange,
  onPublishAgentActivityChange,
}: {
  readonly exposeEnvironment: boolean;
  readonly publishAgentActivity: boolean;
  /** Null when this session cannot change who may connect. */
  readonly requireDeviceApproval: boolean | null;
  readonly requireDeviceApprovalLocked: boolean;
  readonly requireDeviceApprovalManaged: string | undefined;
  readonly onRequireDeviceApprovalChange: (enabled: boolean) => void;
  readonly disabled: boolean;
  readonly operationError: string | null;
  readonly tunnelLimit: number | null;
  readonly onOpenAccountPage: ((page: T3ConnectAccountPageUrl) => void) | null;
  readonly onExposeEnvironmentChange: (enabled: boolean) => void;
  readonly onPublishAgentActivityChange: (enabled: boolean) => void;
}) {
  const gt = useGT();
  return (
    <div className="space-y-3">
      <div className="rounded-lg border">
        <OnboardingToggleRow
          title={gt`Publish this environment`}
          description={gt`Make this environment available to your other devices through T3 Connect.`}
          checked={exposeEnvironment}
          disabled={disabled}
          onCheckedChange={onExposeEnvironmentChange}
        />
        <OnboardingToggleRow
          title={gt`Publish agent activity`}
          description={gt`Send activity from this environment to your mobile clients for push notifications and Live Activities.`}
          checked={publishAgentActivity}
          disabled={disabled}
          onCheckedChange={onPublishAgentActivityChange}
        />
        {requireDeviceApproval !== null ? (
          <OnboardingToggleRow
            title={gt`Require approval for new devices`}
            description={gt`Devices that sign in to your T3 Connect account wait until someone already connected here approves them.`}
            checked={requireDeviceApproval}
            disabled={disabled || requireDeviceApprovalLocked}
            managed={requireDeviceApprovalManaged}
            onCheckedChange={onRequireDeviceApprovalChange}
          />
        ) : null}
      </div>
      {operationError ? (
        <p role="alert" className="text-xs text-destructive">
          {operationError}
        </p>
      ) : null}
      {tunnelLimit !== null ? (
        <OnboardingTunnelLimitAlert onOpenAccountPage={onOpenAccountPage} />
      ) : null}
    </div>
  );
}

function OnboardingTunnelLimitAlert({
  onOpenAccountPage,
}: {
  readonly onOpenAccountPage: ((page: T3ConnectAccountPageUrl) => void) | null;
}) {
  const { upgrade } = useManagedTunnelUsage();
  return (
    <TunnelLimitAlert
      upgrade={upgrade}
      onLinkT3Chat={onOpenAccountPage ? () => onOpenAccountPage("t3-chat") : null}
      onManageTunnels={onOpenAccountPage ? () => onOpenAccountPage("t3-connect") : null}
    />
  );
}

function OnboardingToggleRow({
  title,
  description,
  checked,
  disabled,
  managed,
  onCheckedChange,
}: {
  readonly title: string;
  readonly description: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly managed?: string | undefined;
  readonly onCheckedChange: (enabled: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 border-t border-border/60 px-4 py-3 first:border-t-0">
      <div className="min-w-0">
        <p className="text-sm font-medium">{title}</p>
        <p className="mt-1 text-xs text-muted-foreground">{description}</p>
      </div>
      <ManagedControl reason={managed}>
        <Switch
          aria-label={title}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onCheckedChange}
        />
      </ManagedControl>
    </div>
  );
}

function DevicesStep() {
  const { environments } = useEnvironments();
  const primaryEnvironment = usePrimaryEnvironment();
  const savedEnvironments = environments.filter(
    (environment) => environment.entry.target._tag !== "PrimaryConnectionTarget",
  );
  const [discoveryReady, setDiscoveryReady] = useState(false);

  return (
    <div className="overflow-hidden rounded-lg border">
      <CloudEnvironmentConnectRows
        primaryEnvironmentId={primaryEnvironment?.environmentId ?? null}
        savedEnvironments={savedEnvironments}
        showSavedEnvironments
        refreshWhileEmpty
        onDiscoveryReady={() => setDiscoveryReady(true)}
        empty={
          // Polling skips the skeleton, but "none published" is false until the first list returns.
          discoveryReady ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              <T>
                No other environments are published to your account yet. Publish one from another
                device and it will show up here.
              </T>
            </p>
          ) : (
            <RemoteEnvironmentRowsSkeleton />
          )
        }
      />
    </div>
  );
}
