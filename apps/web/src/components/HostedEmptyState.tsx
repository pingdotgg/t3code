import { useAuth } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { managedRelaySessionAtom, verifiedHostRequestCode } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";

import { APP_DISPLAY_NAME, DESKTOP_DOWNLOAD_URL } from "~/branding";
import {
  decideManagedRelayHostRequestCommand,
  ensureManagedRelaySandboxCommand,
  useManagedRelayHostRequests,
} from "~/cloud/managedRelayState";
import { relayFailureReason } from "~/cloud/relayFailureReason";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "../env";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { useAtomCommand } from "../state/use-atom-command";
import {
  INITIAL_SANDBOX_SETUP_STATE,
  nextSandboxSetupStep,
  type SandboxApproval,
  type SandboxSetupCard,
} from "./HostedEmptyState.logic";
import { InstallT3Commands } from "./InstallT3Commands";
import { retryClerkLoad, useClerkLoadFailed } from "./clerk/clerkLoadFailure";
import { useT3ConnectAuthPrompt } from "./clerk/useT3ConnectAuthPrompt";
import { CloudEnvironmentConnectRows } from "./cloud/CloudEnvironmentConnectList";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { toastManager } from "./ui/toast";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

/** Home screen for the hosted app before any computer is added. */
export function HostedEmptyState() {
  const cloudEnabled = hasCloudPublicConfig();
  const localEnvironmentOff = isLocalEnvironmentDisabled();

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
              {APP_DISPLAY_NAME}
            </span>
          </div>
        </WorkspacePageHeader>

        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              {localEnvironmentOff ? <T>This computer is off</T> : <T>No computer connected</T>}
            </EmptyTitle>
            <EmptyDescription>
              {localEnvironmentOff ? (
                <T>Turn it back on, or connect a different computer.</T>
              ) : cloudEnabled ? (
                <T>Your agents run on your computer.</T>
              ) : (
                <T>Your agents run on your computer. Start T3 Code there first.</T>
              )}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {localEnvironmentOff ? (
              <Button render={<Link to="/settings/connections" />} size="sm">
                <T>Open Environments</T>
              </Button>
            ) : (
              <>
                {cloudEnabled ? <SandboxSetupCard /> : null}
                <ol className="w-full space-y-4 text-left">
                  {cloudEnabled ? <T3ConnectSteps /> : <PairingSteps />}
                </ol>
              </>
            )}
          </EmptyContent>
        </Empty>
      </div>
    </SidebarInset>
  );
}

/**
 * Asks the relay after sign-in to create or wake the account's cloud workspace. Offers to add it
 * to the account while its request waits for approval, shows the card alone while it starts
 * without one, and nothing otherwise.
 */
function SandboxSetupCard() {
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const ensureSandbox = useAtomCommand(ensureManagedRelaySandboxCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const ensure = useEffectEvent((id: string) => ensureSandbox({ accountId: id }));
  // Kept with the account it was fetched for, so one account's code is never shown to another.
  const [shown, setShown] = useState<{
    readonly accountId: string;
    readonly card: SandboxSetupCard;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Runs a relay command on a timer while this screen is mounted. The call creates the workspace, so it is not a query an atom can refetch.
  useEffect(() => {
    if (accountId === null) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let state = INITIAL_SANDBOX_SETUP_STATE;
    const run = async () => {
      const result = await ensure(accountId);
      if (!active) return;
      const step = nextSandboxSetupStep(state, result._tag === "Success" ? result.value : null);
      if (step.state.card !== state.card) {
        const card = step.state.card;
        setShown(card === null ? null : { accountId, card });
      }
      state = step.state;
      if (step.askAgainInMs !== null) {
        timer = setTimeout(() => void run(), step.askAgainInMs);
      }
    };
    void run();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [accountId]);

  if (accountId === null || shown === null || shown.accountId !== accountId) return null;
  const { approval } = shown.card;
  return (
    <div className="w-full rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
      <p className="font-medium">
        {approval === null ? (
          <T>Waking your workspace…</T>
        ) : (
          <T>Your workspace is being prepared</T>
        )}
      </p>
      {approval === null ? null : <SandboxApprovalAction approval={approval} />}
    </div>
  );
}

/**
 * Approves the workspace's `t3 connect --for` request, the one T3 Connect lists under machines
 * waiting to join. Only a listed request whose code matches the workspace's is approved.
 */
function SandboxApprovalAction({ approval }: { readonly approval: SandboxApproval }) {
  const gt = useGT();
  const m = useMessages();
  const requests = useManagedRelayHostRequests();
  const decide = useAtomCommand(decideManagedRelayHostRequestCommand, { reportFailure: false });
  const [adding, setAdding] = useState(false);
  const request =
    requests.data?.find(
      (candidate) =>
        candidate.requestId === approval.requestId &&
        candidate.status === "pending" &&
        verifiedHostRequestCode(candidate) === approval.code,
    ) ?? null;

  const add = async () => {
    if (request === null || requests.accountId === null || adding) return;
    setAdding(true);
    const result = await decide({ accountId: requests.accountId, request, decision: "approve" });
    setAdding(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Could not add workspace`,
      description:
        relayFailureReason(cause) ?? thrownErrorMessage(cause, m) ?? gt`Try again in a moment.`,
    });
  };

  return (
    <>
      <p className="mt-1 text-xs text-muted-foreground">
        <T>
          Add it to your account to finish. Verification code{" "}
          <code className="font-mono text-foreground">
            <Var>{approval.code}</Var>
          </code>
          .
        </T>
      </p>
      <Button size="sm" className="mt-3" disabled={request === null || adding} onClick={add}>
        <T>Add workspace</T>
      </Button>
    </>
  );
}

function T3ConnectSteps() {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // The connection runtime adds compatible computers by itself, which unmounts this screen.
  // A checkbox adds one it left out: a computer removed on this device earlier.
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  return (
    <>
      <SetupStep number={1}>
        {loadFailed ? (
          <Button size="sm" onClick={retryClerkLoad}>
            <T>Retry sign-in</T>
          </Button>
        ) : isSignedIn ? (
          <p className="flex items-center gap-1.5 text-muted-foreground">
            <CheckIcon className="size-4" />
            <T>Signed in</T>
          </p>
        ) : (
          <Button size="sm" disabled={!isLoaded} onClick={openAuthPrompt}>
            <T>Sign in</T>
          </Button>
        )}
      </SetupStep>
      <SetupStep number={2}>
        <RunOnComputer command="t3 connect" />
        {isSignedIn ? (
          <div className="mt-4 space-y-1.5">
            <CloudEnvironmentConnectRows
              primaryEnvironmentId={null}
              savedEnvironments={[]}
              refreshWhileEmpty
              selection={{
                selectedIds,
                onChange: (environmentId, selected) =>
                  setSelectedIds((current) => {
                    const next = new Set(current);
                    if (selected) next.add(environmentId);
                    else next.delete(environmentId);
                    return next;
                  }),
              }}
              empty={
                <p className="text-xs text-muted-foreground">
                  <T>Waiting for your computer…</T>
                </p>
              }
            />
          </div>
        ) : null}
      </SetupStep>
    </>
  );
}

function PairingSteps() {
  return (
    <>
      <SetupStep number={1}>
        <RunOnComputer command="t3 pair" />
      </SetupStep>
      <SetupStep number={2}>
        <Button render={<Link to="/settings/connections" />} size="sm">
          <T>Add pairing link</T>
        </Button>
      </SetupStep>
    </>
  );
}

function SetupStep({
  number,
  children,
}: {
  readonly number: number;
  readonly children: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span className="w-2 shrink-0 pt-1 text-muted-foreground">{number}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

function RunOnComputer({ command }: { readonly command: string }) {
  return (
    <>
      <p>
        <T>Run on your computer:</T>
      </p>
      <InstallT3Commands command={command} className="mt-2" />
      <a
        className="mt-2 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        href={DESKTOP_DOWNLOAD_URL}
        target="_blank"
        rel="noreferrer noopener"
      >
        <T>Or download the desktop app</T>
      </a>
    </>
  );
}
