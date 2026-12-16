import { useAtomValue } from "@effect/atom-react";
import {
  jiraAgentAccountNeedsReconnect,
  jiraAgentAccountSummary,
  jiraAgentBlockedText,
  jiraAgentChipStep,
  jiraAgentNeedsAction,
  jiraAgentRouteSummary,
  jiraAgentStateLabel,
  jiraAgentStateTone,
  jiraAgentTriggerSummary,
  jiraAgentWebhookModeLabel,
  type JiraAgentChipTone,
} from "@t3tools/client-runtime/jira-agent/presentation";
import type {
  EnvironmentId,
  JiraAgentAccount,
  JiraAgentProjectRoute,
  JiraAgentStatus,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { jiraAgentEnvironment, useJiraAgentStatus } from "../../state/jiraAgent";
import { useProjects } from "../../state/entities";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { useDraftPipelines } from "../chat/useDraftPipelines";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsSearchTarget } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import {
  confirmJiraAgentDestructive,
  jiraAgentFailureText,
  JiraPublicUrlNotice,
  type JiraAgentCommandResult,
} from "./jiraAgentShared";
import { openJiraAgentWizard } from "./jiraAgentWizardStore";

const CHIP_VARIANT: Record<JiraAgentChipTone, "outline" | "success" | "warning" | "error"> = {
  neutral: "outline",
  success: "success",
  warning: "warning",
  danger: "error",
};

function JiraAgentStatusChip({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: JiraAgentStatus;
}) {
  const m = useMessages();
  const chip = (
    <Badge variant={CHIP_VARIANT[jiraAgentStateTone(status.state)]} size="sm">
      {jiraAgentStateLabel(status, m)}
    </Badge>
  );
  // A chip that asks for action opens the wizard.
  return jiraAgentNeedsAction(status.state) ? (
    <button
      type="button"
      className="cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => openJiraAgentWizard(environmentId, { step: jiraAgentChipStep(status.state) })}
    >
      {chip}
    </button>
  ) : (
    chip
  );
}

/**
 * The Jira agent, inside the Jira row of Issue trackers: status, agent accounts, the master
 * switch and the project routes. The setup itself is the wizard dialog.
 */
export function JiraAgentSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const query = useJiraAgentStatus(environmentId);
  const status = query.data;
  if (status === null) {
    // Hosts without the Jira agent answer with an error; show nothing for them.
    return null;
  }
  return <JiraAgentBlock environmentId={environmentId} status={status} />;
}

function JiraAgentBlock({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: JiraAgentStatus;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const canEdit = useAtomValue(jiraAgentEnvironment.selectAccount.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(jiraAgentEnvironment.setEnabled, { reportFailure: false });
  const removeAccount = useAtomCommand(jiraAgentEnvironment.removeAccount, {
    reportFailure: false,
  });
  const deleteRoute = useAtomCommand(jiraAgentEnvironment.deleteRoute, { reportFailure: false });
  const { pipelines } = useDraftPipelines(environmentId, true);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const blocked = status.state === "blocked";
  // Remove stays allowed under a policy block, so access can still be revoked.
  const locked = blocked || !canEdit;
  const configured = status.accounts.length > 0;

  const run = async (action: () => Promise<JiraAgentCommandResult>, fallback: string) => {
    setBusy(true);
    setFailure(null);
    const result = await action();
    setBusy(false);
    if (result._tag !== "Success") setFailure(jiraAgentFailureText(result, fallback));
  };

  const confirmRemove = async (account: JiraAgentAccount) => {
    const message = gt`Remove ${{ account: account.displayName }} as a Jira agent?\nThis ends its active Jira sessions with a stop comment, deletes its project routes and unregisters a webhook J4 created. The saved account under Issue trackers stays.`;
    if (!(await confirmJiraAgentDestructive(message))) return;
    await run(
      () => removeAccount({ environmentId, input: { accountId: account.accountId } }),
      gt`Could not remove the Jira agent account.`,
    );
  };

  const confirmDeleteRoute = async (route: JiraAgentProjectRoute) => {
    const message = gt`Delete the route for ${{ project: route.projectKey }}?\nIssues in this Jira project no longer start work here.`;
    if (!(await confirmJiraAgentDestructive(message))) return;
    await run(
      () =>
        deleteRoute({
          environmentId,
          input: { accountId: route.accountId, projectKey: route.projectKey },
        }),
      gt`Could not delete the route.`,
    );
  };

  return (
    <SettingsSearchTarget
      {...searchableSetting("jira-agent")}
      className="mt-3 space-y-3 rounded-xl border border-border/60 p-3"
      data-testid="jira-agent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">
            <T>Jira agent</T>
          </span>
          <JiraAgentStatusChip environmentId={environmentId} status={status} />
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={locked}
          onClick={() => openJiraAgentWizard(environmentId)}
        >
          {configured ? gt`Add or edit` : gt`Set up`}
        </Button>
      </div>
      {blocked ? (
        <p role="alert" className="text-xs text-destructive">
          {jiraAgentBlockedText(status, m)}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>
            Assign, label or comment on a Jira issue to start a chat or pipeline here and follow it
            in the issue.
          </T>
        </p>
      )}
      {configured ? (
        <fieldset disabled={!canEdit} className="m-0 min-w-0 space-y-3 border-0 p-0">
          <label className="flex items-center justify-between gap-3 text-sm">
            <span>
              <T>Jira agent enabled</T>
            </span>
            <Switch
              checked={status.enabled}
              disabled={locked}
              aria-label={gt`Jira agent enabled`}
              onCheckedChange={(checked) =>
                void run(
                  () => setEnabled({ environmentId, input: { enabled: Boolean(checked) } }),
                  gt`Could not change the switch.`,
                )
              }
            />
          </label>
          {blocked ? null : <JiraPublicUrlNotice environmentId={environmentId} status={status} />}
          <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
            {status.accounts.map((account) => (
              <li
                key={account.accountId ?? ""}
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1.5 text-xs"
              >
                <span className="min-w-0">
                  <span className="block truncate">
                    <span className="font-medium">{jiraAgentAccountSummary(account)}</span>
                  </span>
                  <span className="block text-muted-foreground">
                    {jiraAgentWebhookModeLabel(account.webhook.mode, m)} ·{" "}
                    {jiraAgentTriggerSummary(account, m)}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {jiraAgentAccountNeedsReconnect(account) ? (
                    // The account step asks for a fresh API token before it reconnects.
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={locked || busy}
                      onClick={() =>
                        openJiraAgentWizard(environmentId, {
                          step: "account",
                          account: account.accountId,
                        })
                      }
                    >
                      <T>Reconnect</T>
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="ghost-destructive"
                    disabled={!canEdit || busy}
                    onClick={() => void confirmRemove(account)}
                  >
                    <T>Remove</T>
                  </Button>
                </span>
              </li>
            ))}
          </ul>
          {status.routes.length > 0 ? (
            <ul className="space-y-1 text-xs">
              {status.routes.map((route) => (
                <RouteLine
                  key={`${route.accountId ?? ""}:${route.projectKey}`}
                  route={route}
                  names={{
                    project:
                      projects.find((project) => project.id === route.projectId)?.title ?? null,
                    pipeline:
                      pipelines.find((pipeline) => pipeline.id === route.defaultPipelineId)?.name ??
                      null,
                    runtime:
                      route.runtimeMode === null
                        ? null
                        : m(runtimeModeConfig[route.runtimeMode].label),
                  }}
                  disabled={locked || busy}
                  onEdit={() =>
                    openJiraAgentWizard(environmentId, {
                      step: "routes",
                      account: route.accountId,
                    })
                  }
                  onDelete={() => void confirmDeleteRoute(route)}
                />
              ))}
            </ul>
          ) : null}
        </fieldset>
      ) : null}
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
    </SettingsSearchTarget>
  );
}

function RouteLine({
  route,
  names,
  disabled,
  onEdit,
  onDelete,
}: {
  readonly route: JiraAgentProjectRoute;
  readonly names: Parameters<typeof jiraAgentRouteSummary>[1];
  readonly disabled: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const m = useMessages();
  return (
    <li className="flex items-center justify-between gap-3">
      <span className="min-w-0 truncate text-muted-foreground">
        {jiraAgentRouteSummary(route, names, m)}
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <Button size="xs" variant="ghost-muted" disabled={disabled} onClick={onEdit}>
          <T>Edit</T>
        </Button>
        <Button size="xs" variant="ghost-destructive" disabled={disabled} onClick={onDelete}>
          <T>Delete</T>
        </Button>
      </span>
    </li>
  );
}
