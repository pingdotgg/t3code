import { useAtomValue } from "@effect/atom-react";
import {
  linearAgentBlockedText,
  linearAgentChipStep,
  linearAgentNeedsAction,
  linearAgentStateLabel,
  linearAgentStateTone,
  linearAgentWizardStepDone,
  type LinearAgentChipTone,
} from "@t3tools/client-runtime/linear-agent/presentation";
import type { EnvironmentId, LinearAgentStatus } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { linearAgentEnvironment, useLinearAgentStatus } from "../../state/linearAgent";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsSearchTarget } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import {
  linearAgentFailureText,
  PublicUrlNotice,
  useLinearAgentWorkspaceActions,
  WorkspaceActions,
} from "./linearAgentShared";
import { openLinearAgentWizard } from "./linearAgentWizardStore";

const CHIP_VARIANT: Record<LinearAgentChipTone, "outline" | "success" | "warning" | "error"> = {
  neutral: "outline",
  success: "success",
  warning: "warning",
  danger: "error",
};

function LinearAgentStatusChip({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: Pick<LinearAgentStatus, "state" | "blockedBy">;
}) {
  const m = useMessages();
  const chip = (
    <Badge variant={CHIP_VARIANT[linearAgentStateTone(status.state)]} size="sm">
      {linearAgentStateLabel(status, m)}
    </Badge>
  );
  // A chip that asks for action opens the wizard.
  return linearAgentNeedsAction(status.state) ? (
    <button
      type="button"
      className="cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => openLinearAgentWizard(environmentId, linearAgentChipStep(status.state))}
    >
      {chip}
    </button>
  ) : (
    chip
  );
}

/**
 * The Linear agent, inside the Linear row of Issue trackers: status, workspaces, the public URL,
 * the master switch and the team routes. The setup itself is the wizard dialog.
 */
export function LinearAgentSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const query = useLinearAgentStatus(environmentId);
  const status = query.data;
  if (status === null) {
    // Hosts without the Linear agent answer with an error; show nothing for them.
    return null;
  }
  return <LinearAgentBlock environmentId={environmentId} status={status} />;
}

function LinearAgentBlock({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const canEdit = useAtomValue(linearAgentEnvironment.saveApp.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(linearAgentEnvironment.setEnabled, { reportFailure: false });
  const remove = useAtomCommand(linearAgentEnvironment.remove, { reportFailure: false });
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [failure, setFailure] = useState<string | null>(null);
  const workspaces = useLinearAgentWorkspaceActions(environmentId, setFailure);
  const blocked = status.state === "blocked";
  const locked = blocked || !canEdit;
  const configured =
    status.state !== "off" || status.installs.length > 0 || status.clientId !== null;

  const run = async (action: () => ReturnType<typeof setEnabled>, fallback: string) => {
    setFailure(null);
    const result = await action();
    if (result._tag !== "Success") setFailure(linearAgentFailureText(result, fallback));
  };

  const confirmRemove = async () => {
    const message = gt`Remove the Linear agent?\nThis disconnects every workspace, ends their active Linear sessions and forgets the app's secrets and team routes.`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    await run(() => remove({ environmentId, input: {} }), gt`Could not remove the Linear agent.`);
  };

  return (
    <SettingsSearchTarget
      {...searchableSetting("linear-agent")}
      className="mt-3 space-y-3 rounded-xl border border-border/60 p-3"
      data-testid="linear-agent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">
            <T>Linear agent</T>
          </span>
          <LinearAgentStatusChip environmentId={environmentId} status={status} />
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={locked}
            onClick={() => openLinearAgentWizard(environmentId)}
          >
            {configured ? gt`Reconfigure` : gt`Set up`}
          </Button>
          {configured ? (
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={locked}
              onClick={() => void confirmRemove()}
            >
              <T>Remove</T>
            </Button>
          ) : null}
        </div>
      </div>
      {blocked ? (
        <p role="alert" className="text-xs text-destructive">
          {linearAgentBlockedText(status, m)}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>
            Mention or assign J4 in Linear to start a chat or pipeline here and follow it in the
            issue.
          </T>
        </p>
      )}
      {configured ? (
        <fieldset disabled={locked} className="m-0 min-w-0 space-y-3 border-0 p-0">
          <label className="flex items-center justify-between gap-3 text-sm">
            <span>
              <T>Linear agent enabled</T>
            </span>
            <Switch
              checked={status.enabled}
              disabled={locked || status.installs.length === 0}
              aria-label={gt`Linear agent enabled`}
              onCheckedChange={(checked) =>
                void run(
                  () => setEnabled({ environmentId, input: { enabled: Boolean(checked) } }),
                  gt`Could not change the switch.`,
                )
              }
            />
          </label>
          <PublicUrlNotice environmentId={environmentId} status={status} />
          {status.publicUrl ? (
            <div className="text-xs">
              <span className="text-muted-foreground">
                <T>Public URL</T>
              </span>{" "}
              <code className="font-mono">{status.publicUrl}</code>{" "}
              {status.publicUrlCheck ? (
                status.publicUrlCheck.ok ? (
                  <span className="text-success-foreground">
                    {status.publicUrlCheck.latencyMs === null
                      ? gt`Reachable`
                      : gt`Reachable · ${{ ms: status.publicUrlCheck.latencyMs }} ms`}
                  </span>
                ) : (
                  <span className="text-destructive">
                    {status.publicUrlCheck.message ?? gt`Not reachable`}
                  </span>
                )
              ) : null}
            </div>
          ) : null}
          {status.installs.length > 0 ? (
            <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
              {status.installs.map((install) => (
                <li
                  key={install.organizationId}
                  className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-medium">{install.organizationName}</span>
                    <span className="text-muted-foreground"> · {install.appUserName}</span>
                  </span>
                  <WorkspaceActions
                    workspace={install}
                    showConnected={false}
                    disabled={locked}
                    canReconnect={
                      !workspaces.installing && linearAgentWizardStepDone(status, "create-app")
                    }
                    onReconnect={() => void workspaces.install()}
                    onDisconnect={() => void workspaces.confirmDisconnect(install)}
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {status.routes.length > 0 ? (
            <ul className="space-y-1 text-xs">
              {status.routes.map((route) => (
                <li
                  key={`${route.organizationId}:${route.teamId}`}
                  className="flex items-center justify-between gap-3"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-medium">{route.teamKey}</span>
                    <span className="text-muted-foreground">
                      {" · "}
                      {route.accessRemoved
                        ? gt`Linear removed access`
                        : !route.enabled
                          ? gt`Not allowed`
                          : route.projectId === null
                            ? gt`From issue tracker binding`
                            : (projects.find((project) => project.id === route.projectId)?.title ??
                              gt`Unknown project`)}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </fieldset>
      ) : null}
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
    </SettingsSearchTarget>
  );
}
