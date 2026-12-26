import { useAuth } from "@clerk/react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckIcon, DownloadIcon, LogInIcon, RotateCwIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { APP_BASE_NAME, APP_DISPLAY_NAME, DESKTOP_DOWNLOAD_URL } from "~/branding";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "../env";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { isProductFeatureShown } from "../product/productFlags";
import { retryClerkLoad, useClerkLoadFailed } from "./clerk/clerkLoadFailure";
import { useT3ConnectAuthPrompt } from "./clerk/useT3ConnectAuthPrompt";
import { CloudEnvironmentConnectRows } from "./cloud/CloudEnvironmentConnectList";
import { CueConnectFeatureGrid, CueConnectPrivacyNote } from "./cloud/CueConnectFeatureGrid";
import { CommandBlock } from "./CommandBlock";
import { InstallT3Commands } from "./InstallT3Commands";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

/** Home screen for the hosted app before any computer is added. */
export function HostedEmptyState() {
  const cloudEnabled = hasCloudPublicConfig();
  const localEnvironmentOff = isLocalEnvironmentDisabled();

  return (
    <SidebarInset className="h-full min-h-0 flex-1 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
              {APP_DISPLAY_NAME}
            </span>
          </div>
        </WorkspacePageHeader>

        {localEnvironmentOff ? (
          <Empty className="flex-1">
            <EmptyHeader>
              <EmptyTitle>
                <T>This computer is off</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Turn it back on, or connect a different computer.</T>
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button render={<Link to="/settings/connections" />} size="sm">
                <T>Open Environments</T>
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="scrollbar-gutter-both flex flex-1 flex-col overflow-y-auto px-4 py-8 sm:px-6 sm:py-12">
            <div className="mx-auto my-auto flex w-full max-w-2xl flex-col gap-5">
              <div className="flex flex-col items-start gap-3">
                <img
                  src="/apple-touch-icon.png"
                  alt={APP_BASE_NAME}
                  width={48}
                  height={48}
                  className="size-12 rounded-2xl border border-border/60 shadow-xs"
                />
                <div className="space-y-1.5">
                  <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                    {cloudEnabled ? <T>Cue Connect</T> : APP_BASE_NAME}
                  </h1>
                  <p className="max-w-xl text-sm leading-relaxed text-muted-foreground">
                    {cloudEnabled ? (
                      <T>
                        Control your local coding agents from anywhere. Your agents stay on your Mac
                        or servers; sign in to reach them with zero tunnel setup.
                      </T>
                    ) : (
                      <T>Your agents run on your computer. Start Cue there first.</T>
                    )}
                  </p>
                </div>
              </div>

              <div className="rounded-2xl border border-border/80 bg-card/60 p-5 shadow-xs">
                <ol className="w-full space-y-4 text-left">
                  {cloudEnabled ? <T3ConnectSteps /> : <PairingSteps />}
                </ol>
              </div>

              {cloudEnabled ? (
                <>
                  <CueConnectFeatureGrid />
                  <CueConnectPrivacyNote />
                </>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </SidebarInset>
  );
}

function T3ConnectSteps() {
  const gt = useGT();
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
            <RotateCwIcon className="size-3.5" aria-hidden="true" />
            <T>Retry sign-in</T>
          </Button>
        ) : isSignedIn ? (
          <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <CheckIcon className="size-4 text-success-foreground" aria-hidden="true" />
            <T>Signed in to Cue Connect</T>
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={!isLoaded}
              onClick={openAuthPrompt}
              aria-label={gt`Sign in to Cue Connect`}
            >
              <LogInIcon className="size-3.5" aria-hidden="true" />
              <T>Sign in to Cue Connect</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              render={<a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noreferrer noopener" />}
            >
              <DownloadIcon className="size-3.5" aria-hidden="true" />
              <T>Download for Mac</T>
            </Button>
          </div>
        )}
      </SetupStep>
      <SetupStep number={2}>
        <RunOnComputer command="cue connect" showDownloadLink={isSignedIn === true} />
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
        <RunOnComputer command="cue pair" showDownloadLink />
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
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-border/80 bg-background text-2xs font-semibold text-muted-foreground tabular-nums">
        {number}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

function RunOnComputer({
  command,
  showDownloadLink,
}: {
  readonly command: string;
  readonly showDownloadLink: boolean;
}) {
  return (
    <>
      <p className="text-sm text-foreground">
        <T>Run on your computer:</T>
      </p>
      {/* Cue: the desktop app installs `cue`, so only the download link below sets it up. */}
      {isProductFeatureShown("standaloneCli") ? (
        <InstallT3Commands command={command} className="mt-2" />
      ) : (
        <CommandBlock command={command} className="mt-2" />
      )}
      {showDownloadLink ? (
        <a
          className="mt-2 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          href={DESKTOP_DOWNLOAD_URL}
          target="_blank"
          rel="noreferrer noopener"
        >
          <T>Or download the desktop app</T>
        </a>
      ) : null}
    </>
  );
}
