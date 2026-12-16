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
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  JiraAgentAccount,
  JiraAgentProjectOption,
  JiraAgentProjectRoute,
  JiraAgentStatus,
  PipelineId,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { jiraAgentEnvironment, useJiraAgentPublicAccess } from "../../state/jiraAgent.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, confirmAlert } from "../../ui/uikit.ts";
import { RUNTIME_MODE_CHOICES } from "../modelPicker/ModelPicker.tsx";
import { Note, ToggleRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

/** The server's own words for a failed Jira agent request, else the fallback. */
function failureText(result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) {
  const error = squashAtomCommandFailure(result);
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message) || fallback
    : fallback;
}

/**
 * The Jira agent: status, accounts, the master switch and the per-project routing. The first-time
 * setup and any reconnect (account, webhook, test) stay on desktop, web and the CLI.
 */
export function JiraAgentSection(props: { readonly target: SettingsTarget }) {
  const { environmentId } = props.target;
  const atom = jiraAgentEnvironment.status({ environmentId, input: {} });
  const result = useAtomValue(atom);
  const status = AsyncResult.getOrElse(result, () => null);
  // Hosts without the Jira agent answer with an error; show nothing for them.
  return status === null ? null : <JiraAgentBlock environmentId={environmentId} status={status} />;
}

function JiraAgentBlock(props: {
  readonly environmentId: EnvironmentId;
  readonly status: JiraAgentStatus;
}) {
  const m = useMessages();
  const { environmentId, status } = props;
  const canEdit = useAtomValue(jiraAgentEnvironment.setEnabled.permissionAtom(environmentId));
  const publicAccess = useJiraAgentPublicAccess(environmentId);
  const [failure, setFailure] = useState<string | null>(null);
  const blocked = status.state === "blocked";
  const locked = blocked || !canEdit;

  const toggle = async (enabled: boolean) => {
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      jiraAgentEnvironment.setEnabled,
      { environmentId, input: { enabled } },
      { reportFailure: false },
    );
    if (result._tag !== "Success")
      setFailure(failureText(result, m(msg("Could not change the switch."))));
  };
  const remove = async (account: JiraAgentAccount) => {
    const confirmed = await confirmAlert({
      title: m(msg`Remove ${{ account: account.displayName }}?`),
      message: m(
        msg(
          "This ends its active Jira sessions, deletes its project routes and removes a webhook J4 created. The saved account under Issue trackers stays.",
        ),
      ),
      confirmTitle: m(msg("Remove agent account")),
      destructive: true,
    });
    if (!confirmed) return;
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      jiraAgentEnvironment.removeAccount,
      { environmentId, input: { accountId: account.accountId } },
      { reportFailure: false },
    );
    if (result._tag !== "Success")
      setFailure(failureText(result, m(msg("Could not remove the account."))));
  };

  const check = status.publicUrlCheck;
  const publicUrlDetail =
    check === null
      ? null
      : check.ok
        ? check.latencyMs === null
          ? m(msg("Reachable"))
          : m(msg`Reachable · ${{ ms: check.latencyMs }} ms`)
        : (check.message ?? m(msg("Not reachable")));
  const footer = [
    blocked
      ? jiraAgentBlockedText(status, m)
      : m(
          msg(
            "Assign J4 in Jira, add the j4 label or comment /j4 to start a chat or pipeline here and follow it in the issue.",
          ),
        ),
    status.state === "setup-needed"
      ? m(msg("Finish setup on desktop or with t3 jira setup."))
      : null,
    status.state === "needs-reconnect"
      ? m(
          msg(
            "Jira rejected an account's token. Save a fresh token under Issue trackers, then reconnect on web, desktop or with t3 jira setup.",
          ),
        )
      : null,
    blocked ? null : jiraAgentPublicUrlWarning(status, publicAccess, m),
  ]
    .filter((line): line is string => line !== null)
    .join("\n\n");

  return (
    <>
      <GroupedSection title={m(msg("Jira agent"))} footer={footer}>
        <GroupedRow
          icon="circle.inset.filled"
          title={m(msg("Status"))}
          detail={jiraAgentStateLabel(status, m)}
        />
        <ToggleRow
          title={m(msg("Jira agent enabled"))}
          value={status.enabled}
          disabled={locked || status.accounts.length === 0}
          onChange={(value) => void toggle(value)}
        />
        {status.publicUrl === null ? null : (
          <GroupedRow
            icon="globe"
            title={m(msg("Public URL"))}
            subtitle={
              publicUrlDetail === null
                ? status.publicUrl
                : `${status.publicUrl}\n${publicUrlDetail}`
            }
          />
        )}
        {status.accounts.map((account) => (
          <GroupedRow
            key={String(account.accountId)}
            icon="person.2"
            title={jiraAgentAccountSummary(account)}
            subtitle={
              jiraAgentAccountNeedsReconnect(account)
                ? m(
                    msg`Needs reconnect · ${{ webhook: jiraAgentWebhookModeLabel(account.webhook.mode, m) }} · Tap to remove`,
                  )
                : m(
                    msg`${{ webhook: jiraAgentWebhookModeLabel(account.webhook.mode, m) }} · ${{ triggers: jiraAgentTriggerSummary(account, m) }} Tap to remove.`,
                  )
            }
            // A policy block still allows removing, so access can be revoked.
            disabled={!canEdit}
            onPress={() => void remove(account)}
          />
        ))}
      </GroupedSection>
      {failure === null ? null : <Note tone="danger">{failure}</Note>}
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

type ProjectsState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly projects: ReadonlyArray<JiraAgentProjectOption> }
  | { readonly kind: "failed"; readonly message: string };

function AccountRoutes(props: {
  readonly environmentId: EnvironmentId;
  readonly account: JiraAgentAccount;
  readonly status: JiraAgentStatus;
  readonly locked: boolean;
}) {
  const m = useMessages();
  const { environmentId, account, status } = props;
  const [projects, setProjects] = useState<ProjectsState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    void runAtomCommand(
      appAtomRegistry,
      jiraAgentEnvironment.listProjects,
      { environmentId, input: { accountId: account.accountId } },
      { reportFailure: false },
    ).then((result) => {
      if (cancelled) return;
      setProjects(
        result._tag === "Success"
          ? { kind: "ready", projects: result.value.projects }
          : { kind: "failed", message: failureText(result, "") },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, account.accountId]);

  const accountRoutes = status.routes.filter((route) => route.accountId === account.accountId);
  const listed = projects.kind === "ready" ? projects.projects : [];
  const removed = accountRoutes
    .filter((route) => !listed.some((project) => project.key === route.projectKey))
    .map((route) => ({
      key: route.projectKey,
      name: route.projectName,
      routedByOtherAccount: false,
    }));
  const note =
    projects.kind === "loading"
      ? m(msg("Loading projects…"))
      : projects.kind === "failed"
        ? projects.message || m(msg("Could not load the projects from Jira."))
        : m(
            msg(
              "Choose which Jira projects may start work, and which J4 project it runs in. Without a pipeline, a start comment or label starts a chat.",
            ),
          );
  return (
    <>
      <Note {...(projects.kind === "failed" ? { tone: "danger" as const } : {})}>
        {m(msg`Projects · ${{ account: jiraAgentAccountSummary(account) }}`) + "\n" + note}
      </Note>
      {[...listed, ...removed].map((project) => (
        <ProjectRoute
          key={project.key}
          environmentId={environmentId}
          account={account}
          project={project}
          route={accountRoutes.find((route) => route.projectKey === project.key)}
          locked={props.locked}
        />
      ))}
    </>
  );
}

function ProjectRoute(props: {
  readonly environmentId: EnvironmentId;
  readonly account: JiraAgentAccount;
  readonly project: JiraAgentProjectOption;
  readonly route: JiraAgentProjectRoute | undefined;
  readonly locked: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, account, project: jiraProject, route } = props;
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) => project.environmentId === environmentId,
  );
  const pipelinesAtom = serverEnvironment.pipelinesLive({ environmentId, input: {} });
  const pipelines = AsyncResult.getOrElse(useAtomValue(pipelinesAtom), () => null)?.pipelines;
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const current = {
    enabled: route?.enabled ?? false,
    projectId: route?.projectId ?? null,
    defaultPipelineId: route?.defaultPipelineId ?? null,
    runtimeMode: route?.runtimeMode ?? null,
  };
  // Another agent account on this site routes the project; it cannot be taken from here.
  const taken = jiraProject.routedByOtherAccount && route === undefined;
  const disabled = props.locked || saving;

  const save = async (patch: Partial<typeof current>) => {
    setSaving(true);
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      jiraAgentEnvironment.saveRoute,
      {
        environmentId,
        input: {
          route: {
            accountId: account.accountId,
            projectKey: jiraProject.key,
            projectName: jiraProject.name,
            allowedPeople: route?.allowedPeople ?? [],
            ...current,
            ...patch,
          },
        },
      },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag !== "Success")
      setFailure(failureText(result, m(msg("Could not save the route."))));
  };

  const projectOptions: ReadonlyArray<{ readonly id: ProjectId | null; readonly title: string }> = [
    { id: null, title: m(msg("From issue tracker binding")) },
    ...projects.map((project) => ({ id: project.id as ProjectId, title: project.title })),
  ];
  const pickProject = () =>
    void chooseOption(
      m(msg("J4 project")),
      projectOptions.map((option) => ({
        title: option.title,
        selected: option.id === current.projectId,
      })),
    ).then((index) => {
      const option = projectOptions[index];
      if (option !== undefined) void save({ projectId: option.id });
    });
  const pipelineOptions = [
    { id: null, title: m(msg("None, start a chat")) },
    ...(pipelines ?? []).map((pipeline) => ({
      id: pipeline.id as PipelineId,
      title: pipeline.name,
    })),
  ];
  const pickPipeline = () =>
    void chooseOption(
      m(msg("Default pipeline")),
      pipelineOptions.map((option) => ({
        title: option.title,
        selected: option.id === current.defaultPipelineId,
      })),
    ).then((index) => {
      const option = pipelineOptions[index];
      if (option !== undefined) void save({ defaultPipelineId: option.id });
    });
  const runtimeOptions: ReadonlyArray<{ readonly id: RuntimeMode | null; readonly title: string }> =
    [
      { id: null, title: m(msg("Server default")) },
      ...RUNTIME_MODE_CHOICES.map((choice) => ({ id: choice.mode, title: m(choice.label) })),
    ];
  const pickRuntime = () =>
    void chooseOption(
      m(msg("Permissions")),
      runtimeOptions.map((option) => ({
        title: option.title,
        selected: option.id === current.runtimeMode,
      })),
    ).then((index) => {
      const option = runtimeOptions[index];
      if (option !== undefined) void save({ runtimeMode: option.id });
    });

  const j4ProjectTitle = projects.find((project) => project.id === current.projectId)?.title;
  const pipelineName = pipelines?.find(
    (pipeline) => pipeline.id === current.defaultPipelineId,
  )?.name;
  const runtimeTitle = runtimeOptions.find((option) => option.id === current.runtimeMode)?.title;
  const footerLines: string[] = [];
  if (taken) footerLines.push(m(msg("Another Jira agent account already routes this project.")));
  if (current.enabled && projects.length === 0)
    footerLines.push(m(msg("Add a project to this host first.")));
  if (failure !== null) footerLines.push(failure);
  return (
    <GroupedSection
      title={`${jiraProject.name} · ${jiraProject.key}`}
      {...(footerLines.length === 0 ? {} : { footer: footerLines.join("\n\n") })}
    >
      <ToggleRow
        title={m(msg`Allow ${{ project: jiraProject.name }}`)}
        value={current.enabled}
        disabled={disabled || taken}
        onChange={(enabled) => void save({ enabled })}
      />
      {current.enabled ? (
        <>
          <GroupedRow
            title={m(msg("J4 project"))}
            detail={
              current.projectId === null
                ? m(msg("From issue tracker binding"))
                : (j4ProjectTitle ?? m(msg("Choose a project")))
            }
            {...(disabled ? { tint: theme.tertiary } : { onPress: pickProject, chevron: true })}
          />
          <GroupedRow
            title={m(msg("Default pipeline"))}
            detail={pipelineName ?? m(msg("None, start a chat"))}
            {...(disabled ? { tint: theme.tertiary } : { onPress: pickPipeline, chevron: true })}
          />
          <GroupedRow
            title={m(msg("Permissions"))}
            detail={runtimeTitle ?? m(msg("Server default"))}
            {...(disabled ? { tint: theme.tertiary } : { onPress: pickRuntime, chevron: true })}
          />
        </>
      ) : null}
    </GroupedSection>
  );
}
