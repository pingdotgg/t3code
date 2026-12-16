import { linearAgentWizardStepDone } from "@t3tools/client-runtime/linear-agent/presentation";
import type { EnvironmentId, LinearAgentStatus } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { useLinearAgentWorkspaceActions, WorkspaceActions } from "./linearAgentShared";

export function WizardInstallStep({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
}) {
  const gt = useGT();
  const [failure, setFailure] = useState<string | null>(null);
  const { installing, install, confirmDisconnect } = useLinearAgentWorkspaceActions(
    environmentId,
    setFailure,
  );
  const appReady = linearAgentWizardStepDone(status, "create-app");

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          Install the app into a Linear workspace. Linear asks an admin to approve it, then returns
          here.
        </T>
      </p>
      {status.installs.length > 0 ? (
        <ul className="divide-y divide-border/60 rounded-xl border border-border/60">
          {status.installs.map((workspace) => (
            <li
              key={workspace.organizationId}
              className="flex items-center justify-between gap-3 px-3 py-2"
            >
              <div className="min-w-0">
                <div className="truncate font-medium">{workspace.organizationName}</div>
                <div className="truncate text-xs text-muted-foreground">
                  {gt`App user: ${{ name: workspace.appUserName }}`}
                </div>
              </div>
              <WorkspaceActions
                workspace={workspace}
                showConnected
                disabled={false}
                canReconnect={appReady && !installing}
                onReconnect={() => void install()}
                onDisconnect={() => void confirmDisconnect(workspace)}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-center gap-3">
        <Button size="sm" disabled={installing || !appReady} onClick={() => void install()}>
          {installing ? <Spinner className="size-3.5" /> : <PlusIcon className="size-3.5" />}
          {status.installs.length > 0 ? gt`Add another workspace` : gt`Install in Linear`}
        </Button>
        {appReady ? null : (
          <span className="text-xs text-muted-foreground">
            <T>Save the app's client ID and secrets first.</T>
          </span>
        )}
      </div>
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
    </div>
  );
}
