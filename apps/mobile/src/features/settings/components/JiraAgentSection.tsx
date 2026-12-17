import { useAtomValue } from "@effect/atom-react";
import {
  jiraAgentAccountNeedsReconnect,
  jiraAgentAccountSummary,
  jiraAgentBlockedText,
  jiraAgentPublicUrlWarning,
  jiraAgentStateLabel,
  jiraAgentTriggerSummary,
  jiraAgentWebhookModeLabel,
} from "@t3tools/client-runtime/jira-agent/presentation";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  JiraAgentAccount,
  JiraAgentProjectRoute,
  JiraAgentStatus,
  PipelineId,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { useProjects } from "../../../state/entities";
import {
  jiraAgentEnvironment,
  useJiraAgentPublicAccess,
  useJiraAgentStatus,
} from "../../../state/jiraAgent";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { RUNTIME_MODE_CHOICES } from "../../threads/thread-settings-options";
import type { SettingsTarget } from "../settings-environment-filter";
import { SelectRow } from "../SettingsScheduledTasksRouteScreen";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

const SERVER_DEFAULT = "__default__";
const NO_PIPELINE = "__chat__";
const FROM_BINDING = "__binding__";

/** The server's own words for a failed Jira agent request, else the fallback. */
function failureText(result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) {
  const error = squashAtomCommandFailure(result);
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message) || fallback
    : fallback;
}

/**
 * The Jira agent for each selected environment: status, accounts, the master switch and the
 * per-project routing. The first-time setup and any reconnect (account, webhook, test) stay on
 * desktop, web and the CLI.
 */
export function JiraAgentSection(props: { readonly environments: readonly SettingsTarget[] }) {
  return (
    <>
      {props.environments.map((environment) => (
        <EnvironmentJiraAgent
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={props.environments.length > 1 ? environment.label : null}
        />
      ))}
    </>
  );
}

function EnvironmentJiraAgent(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const query = useJiraAgentStatus(props.environmentId);
  // Hosts without the Jira agent answer with an error; show nothing for them.
  return query.data === null ? null : (
    <JiraAgentBlock
      environmentId={props.environmentId}
      environmentLabel={props.label}
      status={query.data}
    />
  );
}

function JiraAgentBlock(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly status: JiraAgentStatus;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, status } = props;
  const canEdit = useAtomValue(jiraAgentEnvironment.setEnabled.permissionAtom(environmentId));
  const publicAccess = useJiraAgentPublicAccess(environmentId);
  const setEnabled = useAtomCommand(jiraAgentEnvironment.setEnabled, { reportFailure: false });
  const removeAccount = useAtomCommand(jiraAgentEnvironment.removeAccount, {
    reportFailure: false,
  });
  const [failure, setFailure] = useState<string | null>(null);
  const blocked = status.state === "blocked";
  const locked = blocked || !canEdit;
  const title = gt`Jira agent`;

  const toggle = async (enabled: boolean) => {
    setFailure(null);
    const result = await setEnabled({ environmentId, input: { enabled } });
    if (result._tag !== "Success")
      setFailure(failureText(result, gt`Could not change the switch.`));
  };
  const confirmRemove = (account: JiraAgentAccount) =>
    Dialog.confirm({
      title: gt`Remove ${{ account: account.displayName }}?`,
      message: gt`This ends its active Jira sessions, deletes its project routes and removes a webhook J4 created. The saved account under Issue trackers stays.`,
      confirmText: gt`Remove agent account`,
      destructive: true,
      onConfirm: () => {
        setFailure(null);
        void removeAccount({ environmentId, input: { accountId: account.accountId } }).then(
          (result) => {
            if (result._tag !== "Success")
              setFailure(failureText(result, gt`Could not remove the account.`));
          },
        );
      },
    });

  const check = status.publicUrlCheck;
  const publicUrlValue =
    status.publicUrl === null
      ? gt`Not set`
      : check === null
        ? status.publicUrl
        : check.ok
          ? check.latencyMs === null
            ? gt`${{ url: status.publicUrl }} · Reachable`
            : gt`${{ url: status.publicUrl }} · Reachable · ${{ ms: check.latencyMs }} ms`
          : gt`${{ url: status.publicUrl }} · ${{ message: check.message ?? gt`Not reachable` }}`;
  const footer = [
    blocked
      ? jiraAgentBlockedText(status, messages)
      : gt`Assign J4 in Jira, add the j4 label or comment /j4 to start a chat or pipeline here and follow it in the issue.`,
    status.state === "setup-needed" ? gt`Finish setup on desktop or with t3 jira setup.` : null,
    status.state === "needs-reconnect"
      ? gt`Jira rejected an account's token. Save a fresh token under Issue trackers, then reconnect on web, desktop or with t3 jira setup.`
      : null,
    blocked ? null : jiraAgentPublicUrlWarning(status, publicAccess, messages),
    failure,
  ]
    .filter((line): line is string => line !== null)
    .join("\n\n");

  return (
    <>
      <SettingsSection
        title={
          props.environmentLabel === null
            ? title
            : gt`Jira agent · ${{ environment: props.environmentLabel }}`
        }
        footer={footer}
      >
        <SettingsRow
          icon="circle.inset.filled"
          label={gt`Status`}
          value={jiraAgentStateLabel(status, messages)}
          valuePosition="trailing"
        />
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt`Jira agent enabled`}
          value={status.enabled}
          disabled={locked || status.accounts.length === 0}
          onValueChange={(value) => void toggle(value)}
        />
        {status.publicUrl !== null ? (
          <SettingsRow
            icon="globe"
            label={gt`Public URL`}
            value={publicUrlValue}
            valuePosition="below"
          />
        ) : null}
        {status.accounts.map((account) => (
          <SettingsRow
            key={String(account.accountId)}
            icon="person.2"
            label={jiraAgentAccountSummary(account)}
            value={
              jiraAgentAccountNeedsReconnect(account)
                ? gt`Needs reconnect · ${{ webhook: jiraAgentWebhookModeLabel(account.webhook.mode, messages) }}. Tap to remove.`
                : gt`${{ webhook: jiraAgentWebhookModeLabel(account.webhook.mode, messages) }} · ${{ triggers: jiraAgentTriggerSummary(account, messages) }} Tap to remove.`
            }
            valuePosition="below"
            // A policy block still allows removing, so access can be revoked.
            disabled={!canEdit}
            onPress={() => confirmRemove(account)}
          />
        ))}
      </SettingsSection>
      {status.accounts
        .filter((account) => account.status === "connected")
        .map((account) => (
          <AccountRoutes
            key={String(account.accountId)}
            environmentId={environmentId}
            account={account}
            status={status}
            locked={locked}
          />
        ))}
    </>
  );
}

/** Only routed projects: a Jira site can have hundreds, so new ones are added on web or desktop. */
function AccountRoutes(props: {
  readonly environmentId: EnvironmentId;
  readonly account: JiraAgentAccount;
  readonly status: JiraAgentStatus;
  readonly locked: boolean;
}) {
  const gt = useGT();
  const { environmentId, account, status } = props;
  const accountRoutes = status.routes.filter((route) => route.accountId === account.accountId);
  return (
    <>
      <SettingsSection
        title={gt`Projects · ${{ account: jiraAgentAccountSummary(account) }}`}
        footer={gt`Choose which J4 project each Jira project runs in. Without a pipeline, a start comment or label starts a chat. Add projects on web, desktop or with t3 jira setup.`}
      >
        {null}
      </SettingsSection>
      {accountRoutes.map((route) => (
        <ProjectRoute
          key={route.projectKey}
          environmentId={environmentId}
          route={route}
          locked={props.locked}
        />
      ))}
    </>
  );
}

function ProjectRoute(props: {
  readonly environmentId: EnvironmentId;
  readonly route: JiraAgentProjectRoute;
  readonly locked: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, route } = props;
  const saveRoute = useAtomCommand(jiraAgentEnvironment.saveRoute, { reportFailure: false });
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const pipelines = useEnvironmentQuery(
    serverEnvironment.pipelinesLive({ environmentId, input: {} }),
  ).data?.pipelines;
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const current = {
    enabled: route.enabled,
    projectId: route.projectId,
    defaultPipelineId: route.defaultPipelineId,
    runtimeMode: route.runtimeMode,
  };
  const disabled = props.locked || saving;
  const jiraProjectName = route.projectName || route.projectKey;

  const save = async (patch: Partial<typeof current>) => {
    setSaving(true);
    setFailure(null);
    const result = await saveRoute({
      environmentId,
      input: {
        route: {
          accountId: route.accountId,
          projectKey: route.projectKey,
          projectName: route.projectName,
          allowedPeople: route.allowedPeople,
          ...current,
          ...patch,
        },
      },
    });
    setSaving(false);
    if (result._tag !== "Success") setFailure(failureText(result, gt`Could not save the route.`));
  };

  const j4ProjectTitle = projects.find((project) => project.id === current.projectId)?.title;
  const pipelineName = pipelines?.find(
    (pipeline) => pipeline.id === current.defaultPipelineId,
  )?.name;
  const runtimeLabel = RUNTIME_MODE_CHOICES.find(
    (choice) => choice.mode === current.runtimeMode,
  )?.label;
  const projectActions: MenuAction[] = [
    {
      id: FROM_BINDING,
      title: gt`From issue tracker binding`,
      state: current.projectId === null ? "on" : "off",
    },
    ...projects.map((project) => ({
      id: project.id,
      title: project.title,
      state: project.id === current.projectId ? ("on" as const) : ("off" as const),
    })),
  ];
  const pipelineActions: MenuAction[] = [
    {
      id: NO_PIPELINE,
      title: gt`None, start a chat`,
      state: current.defaultPipelineId === null ? "on" : "off",
    },
    ...(pipelines ?? []).map((pipeline) => ({
      id: pipeline.id,
      title: pipeline.name,
      state: pipeline.id === current.defaultPipelineId ? ("on" as const) : ("off" as const),
    })),
  ];
  const runtimeActions: MenuAction[] = [
    {
      id: SERVER_DEFAULT,
      title: gt`Server default`,
      state: current.runtimeMode === null ? "on" : "off",
    },
    ...RUNTIME_MODE_CHOICES.map((choice) => ({
      id: choice.mode,
      title: messages(choice.label),
      state: choice.mode === current.runtimeMode ? ("on" as const) : ("off" as const),
    })),
  ];

  const noProject = current.enabled && projects.length === 0;
  const footerLines: string[] = [];
  if (noProject) footerLines.push(gt`Add a project to this host first.`);
  if (failure !== null) footerLines.push(failure);

  return (
    <SettingsSection
      title={route.projectName ? `${route.projectName} · ${route.projectKey}` : route.projectKey}
      footer={footerLines.length === 0 ? undefined : footerLines.join("\n\n")}
    >
      <SettingsSwitchRow
        icon="checkmark.circle"
        label={gt`Allow ${{ project: jiraProjectName }}`}
        value={current.enabled}
        disabled={disabled}
        onValueChange={(enabled) => void save({ enabled })}
      />
      {current.enabled ? (
        <>
          <SelectRow
            borderTop
            label={gt`J4 project`}
            value={
              current.projectId === null
                ? gt`From issue tracker binding`
                : (j4ProjectTitle ?? gt`Choose a project`)
            }
            actions={disabled ? [] : projectActions}
            onSelect={(id) =>
              void save({ projectId: id === FROM_BINDING ? null : (id as ProjectId) })
            }
          />
          <SelectRow
            borderTop
            label={gt`Default pipeline`}
            value={pipelineName ?? gt`None, start a chat`}
            actions={disabled ? [] : pipelineActions}
            onSelect={(id) =>
              void save({ defaultPipelineId: id === NO_PIPELINE ? null : (id as PipelineId) })
            }
          />
          <SelectRow
            borderTop
            label={gt`Permissions`}
            value={runtimeLabel === undefined ? gt`Server default` : messages(runtimeLabel)}
            actions={disabled ? [] : runtimeActions}
            onSelect={(id) =>
              void save({ runtimeMode: id === SERVER_DEFAULT ? null : (id as RuntimeMode) })
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
