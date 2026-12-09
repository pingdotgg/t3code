import { useAuth } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import type { EnvironmentId, SandboxEnsureResult } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { CheckIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";

import { APP_DISPLAY_NAME, DESKTOP_DOWNLOAD_URL } from "~/branding";
import { ensureManagedRelaySandboxCommand } from "~/cloud/managedRelayState";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "../env";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { globalUiPolicyAtom } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { InstallT3Commands } from "./InstallT3Commands";
import { retryClerkLoad, useClerkLoadFailed } from "./clerk/clerkLoadFailure";
import { useT3ConnectAuthPrompt } from "./clerk/useT3ConnectAuthPrompt";
import { CloudEnvironmentConnectRows } from "./cloud/CloudEnvironmentConnectList";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

/** Home screen for the hosted app before any computer is added. */
export function HostedEmptyState() {
  const cloudEnabled = hasCloudPublicConfig();
  const localEnvironmentOff = isLocalEnvironmentDisabled();
  const appName = useAtomValue(globalUiPolicyAtom)?.appName ?? APP_DISPLAY_NAME;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
              {appName}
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

const waitForSandbox = Effect.fnUntraced(function* <E>(
  ensureOnce: Effect.Effect<SandboxEnsureResult, E>,
  onStarting: () => void,
) {
  let result = yield* ensureOnce.pipe(
    Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 2 }),
  );
  while (result.status === "starting") {
    onStarting();
    yield* Effect.sleep("4 seconds");
    result = yield* ensureOnce.pipe(Effect.retry(Schedule.spaced("4 seconds")));
  }
});

/**
 * Asks the relay after sign-in to create or wake the account's cloud workspace, which links
 * itself. Shows a card while it starts, and nothing otherwise.
 */
function SandboxSetupCard() {
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const ensureSandbox = useAtomCommand(ensureManagedRelaySandboxCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const ensure = useEffectEvent((id: string) => ensureSandbox({ accountId: id }));
  // Kept with the account it was fetched for, so a card never carries over to another account.
  const [startingFor, setStartingFor] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Runs a relay command on a timer while this screen is mounted. The call creates the workspace, so it is not a query an atom can refetch.
  useEffect(() => {
    if (accountId === null) return;
    const ensureOnce = Effect.promise(() => ensure(accountId)).pipe(
      Effect.flatMap((result) =>
        result._tag === "Success" ? Effect.succeed(result.value) : Effect.fail(result),
      ),
    );
    // A relay that runs no sandboxes, or a ready sandbox, shows nothing. A failure is retried
    // twice before the card shows, and for as long as it does.
    const fiber = Effect.runFork(
      waitForSandbox(ensureOnce, () => setStartingFor(accountId)).pipe(
        Effect.tap(() => Effect.sync(() => setStartingFor(null))),
        Effect.ignore,
      ),
    );
    return () => fiber.interruptUnsafe();
  }, [accountId]);

  if (accountId === null || startingFor !== accountId) return null;
  return (
    <div className="w-full rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
      <p className="font-medium">
        <T>Waking your workspace…</T>
      </p>
    </div>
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
