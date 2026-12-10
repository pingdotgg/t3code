import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useComposerMenuState } from "../chat/useComposerMenuState";
import { m as resolveMessage } from "../../i18n/messages";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useEnvironmentsWithScope } from "../../state/session";
import { mapAtomCommandResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import {
  checkProjectAccess,
  reportProjectFailure,
  useProjectGroupUpdate,
  type ProjectGroupUpdate,
} from "../../hooks/useProjectGroupUpdate";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { useLayoutPageLocation } from "../../layout/pageNavigation";
import { useLayoutPane } from "../../layout/layoutPaneContext";
import { closeLayoutProject } from "../../layout/layoutActions";
import { SmileIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { lazy, Suspense, useRef, useState, type ReactNode } from "react";
import { T, useGT, useMessages, plural, part } from "gt-react";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { releaseProjectDraftUploads } from "../../lib/composerDraftUploads";
import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import {
  derivePhysicalProjectKey,
  SCRATCH_PROJECT_TITLE,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  PROJECT_GROUPING_MODE_LABELS,
  withProjectGroupingOverride,
  type SidebarProjectGroupMember,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useThreadShells, waitForProjectRemoval } from "../../state/entities";
import { refreshProjectFaviconUrl } from "../../state/assets";
import { projectEnvironment } from "../../state/projects";
import { ProjectFavicon } from "../ProjectFavicon";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import {
  canPickExternalProjectFavicon,
  ProjectFaviconPickerDialog,
} from "./ProjectFaviconPickerDialog";
import { ProjectActionsSettings } from "./ProjectActionsSettings";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { ProjectRepositoriesSettings } from "./ProjectRepositoriesSettings";
import { ProjectWorktreeLayoutSettings } from "./ProjectWorktreeLayoutSettings";
import {
  defaultProjectIcon,
  hasDefaultProjectIcon,
  projectGroupTitleNeedsUpdate,
  scopeProjectSettingsGroup,
} from "./ProjectSettingsPanel.logic";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";
import { readUnloadedThreadCount } from "../../state/olderSettledShelf";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TooltipPath } from "../ui/tooltip";

const ProjectIconPickerDialog = lazy(() =>
  import("./ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

function isGroupingSelection(value: unknown): value is SidebarProjectGroupingMode | "inherit" {
  return (
    value === "inherit" ||
    value === "repository" ||
    value === "repository_path" ||
    value === "separate"
  );
}

// Grouping overrides are client settings, so they stay editable without project write access.
function CheckoutGroupingSelect({ member }: { member: SidebarProjectGroupMember }) {
  const gt = useGT();
  const m = useMessages();
  const overrideKey = derivePhysicalProjectKey(member);
  const globalMode = useClientSettings((settings) => settings.sidebarProjectGroupingMode);
  const selection = useClientSettings(
    (settings) => settings.sidebarProjectGroupingOverrides?.[overrideKey] ?? "inherit",
  );
  return (
    <Select
      value={selection}
      onValueChange={(value) => {
        if (!isGroupingSelection(value)) return;
        persistClientSettingsUpdate((current) => ({
          ...current,
          sidebarProjectGroupingOverrides: withProjectGroupingOverride(
            current.sidebarProjectGroupingOverrides,
            overrideKey,
            value,
          ),
        })).catch((error) => {
          console.error("Failed to save checkout grouping rule", error);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not save grouping rule`,
              description:
                error instanceof Error
                  ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
                  : gt`An error occurred.`,
            }),
          );
        });
      }}
    >
      <SelectTrigger
        variant="well"
        size="sm"
        title={
          selection === "inherit"
            ? gt`Default (${{ mode: m(PROJECT_GROUPING_MODE_LABELS[globalMode]) }})`
            : m(PROJECT_GROUPING_MODE_LABELS[selection])
        }
        aria-label={gt`Grouping rule for ${{ path: member.workspaceRoot }} on ${{
          environment: member.environmentLabel
            ? `${member.environmentLabel} (${member.environmentId})`
            : member.environmentId,
        }}`}
      >
        <SelectValue>
          {selection === "inherit"
            ? gt({ context: "grouping rule follows the global default" })`Default`
            : m(PROJECT_GROUPING_MODE_LABELS[selection])}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem value="inherit">
          <T>Use global default</T>
        </SelectItem>
        <SelectItem value="repository">{m(PROJECT_GROUPING_MODE_LABELS.repository)}</SelectItem>
        <SelectItem value="repository_path">
          {m(PROJECT_GROUPING_MODE_LABELS.repository_path)}
        </SelectItem>
        <SelectItem value="separate">{m(PROJECT_GROUPING_MODE_LABELS.separate)}</SelectItem>
      </SelectPopup>
    </Select>
  );
}

export type ProjectSettingsCategory = "general" | "source-control" | "project";

interface ProjectSelection {
  readonly key: string;
  readonly environmentId: EnvironmentId | null;
  readonly checkoutKey: string | null;
  readonly memberKeys: ReadonlyArray<string>;
}

function sameProjectSelection(a: ProjectSelection | null, b: ProjectSelection): boolean {
  return (
    a !== null &&
    a.key === b.key &&
    a.environmentId === b.environmentId &&
    a.checkoutKey === b.checkoutKey &&
    a.memberKeys.length === b.memberKeys.length &&
    a.memberKeys.every((key, index) => key === b.memberKeys[index])
  );
}

export function ProjectSettingsPanel({
  projectKey,
  environmentId = null,
  checkoutKey = null,
  unavailable,
  header,
}: {
  projectKey: string;
  environmentId?: EnvironmentId | null;
  checkoutKey?: string | null;
  unavailable?: ReactNode;
  /** A page-level card above the project's sections. */
  header?: ReactNode;
}) {
  const gt = useGT();
  const groups = useSettingsProjectGroups();
  const { pathname, search } = useLayoutPageLocation();
  const { focused } = useLayoutPane();

  const selected = groups.find((group) => group.projectKey === projectKey) ?? null;
  const members =
    selected?.memberProjects.filter(
      (member) =>
        (environmentId === null || member.environmentId === environmentId) &&
        (checkoutKey === null || member.physicalProjectKey === checkoutKey),
    ) ?? [];

  // Retain group members so grouping-rule changes can follow the project to its new group.
  const [lastSelection, setLastSelection] = useState<ProjectSelection | null>(null);
  if (selected && members.length > 0) {
    const current: ProjectSelection = {
      key: selected.projectKey,
      environmentId,
      checkoutKey,
      memberKeys: members.map((member) => member.physicalProjectKey),
    };
    if (!sameProjectSelection(lastSelection, current)) setLastSelection(current);
  }

  const successor =
    members.length === 0 &&
    lastSelection?.key === projectKey &&
    lastSelection.environmentId === environmentId &&
    lastSelection.checkoutKey === checkoutKey
      ? groups.find((group) =>
          group.memberProjects.some((member) =>
            lastSelection.memberKeys.includes(member.physicalProjectKey),
          ),
        )
      : undefined;
  if (focused && successor) {
    return (
      <Navigate
        to={pathname}
        search={{
          ...(search.pane === 1 ? { pane: 1 as const } : {}),
          project: successor.projectKey,
          machine: environmentId ?? undefined,
          checkout: checkoutKey ?? undefined,
        }}
        replace
        hashScrollIntoView={false}
      />
    );
  }

  if ((!selected || members.length === 0) && unavailable != null) return unavailable;

  if (!selected) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-body text-muted-foreground">
        {groups.length === 0
          ? gt`Add a project from the sidebar to configure it here.`
          : gt`This project is no longer available.`}
      </div>
    );
  }
  if (members.length === 0)
    return (
      <p className="p-8 text-body text-muted-foreground">
        <T>This checkout is no longer available in the selected project and environment.</T>
      </p>
    );
  const scopedGroup = scopeProjectSettingsGroup(selected, members);
  return (
    <ProjectDetail
      key={`${selected.projectKey}:${environmentId ?? "all"}:${checkoutKey ?? "all"}`}
      group={scopedGroup}
      allMembers={selected.memberProjects}
      hasOtherMembers={members.length < selected.memberProjects.length}
      header={header}
    />
  );
}

function ProjectDetail({
  group,
  allMembers,
  hasOtherMembers,
  header,
}: {
  group: SidebarProjectSnapshot;
  /** Pin and archive belong to the whole project, even when one machine is picked. */
  allMembers: ReadonlyArray<SidebarProjectGroupMember>;
  hasOtherMembers: boolean;
  header?: ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate({ from: "/settings" });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const editableIds = useEnvironmentsWithScope(allMembers, AuthOrchestrationOperateScope);
  const canEditGroup = group.memberProjects.every((member) =>
    editableIds.has(member.environmentId),
  );
  const filePickerProject =
    group.memberProjects.find(
      (member) => environmentById.get(member.environmentId)?.serverConfig != null,
    ) ?? group.memberProjects[0]!;
  const threads = useThreadShells();
  const deleteProject = useOrchestrationCommand(projectEnvironment.delete, {
    reportFailure: false,
  });
  const projectNameEditedRef = useRef(false);

  const faviconPath = group.faviconPath ?? null;
  const projectIcon = group.projectIcon ?? null;
  const pickProjectFavicon =
    typeof window !== "undefined" &&
    group.memberProjects.every(
      (member) =>
        member.environmentId === primaryEnvironmentId &&
        canPickExternalProjectFavicon(member.workspaceRoot, navigator.platform),
    )
      ? window.desktopBridge?.pickProjectFavicon
      : undefined;

  const { updateProjectGroup, canOrganizeProjectGroup } = useProjectGroupUpdate();
  const updateAllMembers = (
    input: ProjectGroupUpdate | ((member: SidebarProjectGroupMember) => ProjectGroupUpdate),
    failureTitle: string,
  ) => updateProjectGroup(group.memberProjects, input, failureTitle);
  const canOrganize =
    allMembers.every((member) => editableIds.has(member.environmentId)) &&
    canOrganizeProjectGroup(allMembers);
  const [isOrganizing, setIsOrganizing] = useState(false);
  const organize = async (input: ProjectGroupUpdate, failureTitle: string) => {
    setIsOrganizing(true);
    await updateProjectGroup(allMembers, input, failureTitle);
    setIsOrganizing(false);
  };

  const renameGroup = async (input: HTMLInputElement, wasEdited: boolean) => {
    const title = input.value.trim();
    if (!title) {
      input.value = group.displayName;
      toastManager.add({ type: "warning", title: gt`Project title cannot be empty` });
      return;
    }
    if (!projectGroupTitleNeedsUpdate(group.memberProjects, title, wasEdited)) return;
    await updateAllMembers({ title }, gt`Failed to rename project`);
  };

  const [faviconPickerOpen, setFaviconPickerOpen] = useComposerMenuState(!canEditGroup);
  const [iconPickerOpen, setIconPickerOpen] = useComposerMenuState(!canEditGroup);
  const [isSavingFavicon, setIsSavingFavicon] = useState(false);
  const savingFaviconRef = useRef(false);
  const setProjectIcon = async (input: Parameters<typeof updateAllMembers>[0]) => {
    if (savingFaviconRef.current) return;
    savingFaviconRef.current = true;
    setIsSavingFavicon(true);
    await updateAllMembers(input, gt`Failed to update project icon`);
    for (const member of group.memberProjects) {
      const update = typeof input === "function" ? input(member) : input;
      if (update.faviconPath === undefined || update.projectIcon) continue;
      refreshProjectFaviconUrl({
        environmentId: member.environmentId,
        cwd: member.workspaceRoot,
        faviconPath: update.faviconPath,
      });
    }
    savingFaviconRef.current = false;
    setIsSavingFavicon(false);
  };

  const hasMultipleCheckouts = group.memberProjects.length > 1;
  const canResetScratchTitle =
    group.memberProjects.every((member) => member.isScratch) &&
    group.memberProjects.some((member) => member.title !== SCRATCH_PROJECT_TITLE);

  const removeMembers = async (members: ReadonlyArray<SidebarProjectGroupMember>) => {
    if (checkProjectAccess(members, gt`Failed to remove project`)) return;
    const api = readLocalApi();
    if (!api) return;

    const { projectThreads, isWholeGroup, confirmationMessage } = planProjectRemoval(
      {
        members,
        groupMemberCount: group.memberProjects.length,
        hasOtherMembers,
        displayName: group.displayName,
        threads,
        unloadedThreadCount: readUnloadedThreadCount(members, threads),
      },
      resolveMessage,
    );
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(confirmationMessage, { variant: "destructive" }),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return;
    if (checkProjectAccess(members, gt`Failed to remove project`)) return;

    const draftStore = useComposerDraftStore.getState();
    const remainingMember = allMembers.find(
      (candidate) =>
        !members.some(
          (member) =>
            member.environmentId === candidate.environmentId && member.id === candidate.id,
        ),
    );
    for (const member of members) {
      if (checkProjectAccess([member], gt`Failed to remove project`)) return;
      const memberThreads = projectThreads.filter(
        (thread) => thread.environmentId === member.environmentId && thread.projectId === member.id,
      );
      const result = mapAtomCommandResult(
        await deleteProject({
          environmentId: member.environmentId,
          input: {
            projectId: member.id,
            force: true,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        reportProjectFailure(gt`Failed to remove "${{ title: member.title }}"`, result);
        return;
      }
      const projectRef = scopeProjectRef(member.environmentId, member.id);
      await waitForProjectRemoval(projectRef);
      releaseProjectDraftUploads(
        projectRef,
        memberThreads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
      );
      // A checkout holds its ordinary draft plus one draft per thread group; move them all.
      if (remainingMember) {
        const drafts = Object.entries(useComposerDraftStore.getState().draftThreadsByThreadKey);
        for (const [draftId, draft] of drafts) {
          if (draft.environmentId !== member.environmentId || draft.projectId !== member.id) {
            continue;
          }
          if (draft.promotedTo) continue;
          draftStore.setDraftThreadContext(DraftId.make(draftId), {
            projectRef: scopeProjectRef(remainingMember.environmentId, remainingMember.id),
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
          });
        }
      }
      closeLayoutProject(
        projectRef,
        memberThreads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
      );
      draftStore.clearProjectDraftThreadId(projectRef);
    }

    if (isWholeGroup && !hasOtherMembers) {
      void navigate({
        to: "/settings/projects",
        search: ({ machine }) => ({ project: undefined, machine, checkout: undefined }),
        replace: true,
      });
    }
  };

  const checkoutsByEnvironment = new Map<EnvironmentId, SidebarProjectGroupMember[]>();
  for (const member of group.memberProjects) {
    const members = checkoutsByEnvironment.get(member.environmentId);
    if (members) members.push(member);
    else checkoutsByEnvironment.set(member.environmentId, [member]);
  }
  const checkoutRemoveButton = (member: SidebarProjectGroupMember) => (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost-destructive"
            disabled={!editableIds.has(member.environmentId)}
            onClick={() => void removeMembers([member])}
            aria-label={gt`Remove checkout ${{ path: member.workspaceRoot }}`}
          >
            <Trash2Icon />
          </Button>
        }
      />
      <TooltipPopup side="top">
        <T>Remove checkout</T>
      </TooltipPopup>
    </Tooltip>
  );
  const checkoutControls = (member: SidebarProjectGroupMember) => (
    <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-auto">
      <div className="min-w-0 flex-1 @min-[32rem]/settings-row:w-44 @min-[32rem]/settings-row:flex-none">
        <Tooltip>
          <TooltipTrigger render={<div />}>
            <CheckoutGroupingSelect member={member} />
          </TooltipTrigger>
          <TooltipPopup>
            <T>
              Grouping rule decides how each checkout joins project groups in the sidebar. Changing
              it can move a checkout to a different project.
            </T>
          </TooltipPopup>
        </Tooltip>
      </div>
      {hasMultipleCheckouts ? checkoutRemoveButton(member) : null}
    </div>
  );
  const checkoutStatus = (environmentId: EnvironmentId) => {
    const environment = environmentById.get(environmentId);
    const isPrimary = environmentId === primaryEnvironmentId;
    const online = environment?.connection.phase === "connected";
    return (
      <Badge variant={isPrimary ? "secondary" : online ? "success" : "unavailable"}>
        {isPrimary
          ? gt`This device`
          : online
            ? gt({ context: "connection status" })`Online`
            : gt({ context: "connection status" })`Offline`}
      </Badge>
    );
  };
  // Every checkout shows, even a lone one, so where the project lives is always visible.
  const checkoutChoices = (
    <SettingsSection title={gt`Checkouts`}>
      {Array.from(checkoutsByEnvironment, ([environmentId, members]) => {
        if (checkoutsByEnvironment.size === 1) {
          return members.map((member) => (
            <SettingsRow
              key={member.physicalProjectKey}
              title={member.environmentLabel ?? gt`Environment`}
              description={
                <Tooltip>
                  <TooltipTrigger
                    render={<span className="block truncate font-mono" tabIndex={0} />}
                  >
                    {member.workspaceRoot}
                  </TooltipTrigger>
                  <TooltipPopup>{member.workspaceRoot}</TooltipPopup>
                </Tooltip>
              }
              leading={
                <EnvironmentMachineIcon
                  kind={resolveEnvironmentMachineKind(
                    environmentById.get(member.environmentId)?.serverConfig ?? null,
                  )}
                />
              }
              control={
                <>
                  {checkoutStatus(member.environmentId)}
                  {checkoutControls(member)}
                </>
              }
            />
          ));
        }
        const firstMember = members[0]!;
        const hasMultiple = members.length > 1;
        const environment = environmentById.get(environmentId);
        const labels = environment
          ? settingsScopeEnvironmentLabels(environment, environments)
          : {
              primary: firstMember.environmentLabel ?? gt`Environment`,
              secondary: environmentId,
            };
        return (
          <SettingsRow
            key={environmentId}
            title={labels.primary}
            leading={
              <EnvironmentMachineIcon
                kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
              />
            }
            description={
              <>
                {labels.secondary ? (
                  <span className="block truncate">{labels.secondary}</span>
                ) : null}
                {!hasMultiple ? (
                  <SharedTooltipTrigger
                    render={<span className="block truncate font-mono" />}
                    label={<TooltipPath>{firstMember.workspaceRoot}</TooltipPath>}
                  >
                    {firstMember.workspaceRoot}
                  </SharedTooltipTrigger>
                ) : null}
              </>
            }
            control={
              <>
                {checkoutStatus(environmentId)}
                {!hasMultiple ? checkoutControls(firstMember) : null}
              </>
            }
          >
            {hasMultiple ? (
              <div className="space-y-3 pb-2 pt-1">
                {members.map((member) => (
                  <div
                    key={member.physicalProjectKey}
                    className="flex min-w-0 flex-col gap-1.5 @min-[36rem]/settings-row:flex-row @min-[36rem]/settings-row:items-center @min-[36rem]/settings-row:justify-between @min-[36rem]/settings-row:gap-3"
                  >
                    <SharedTooltipTrigger
                      render={
                        <span className="min-w-0 max-w-full truncate font-mono text-meta text-muted-foreground/80" />
                      }
                      label={<TooltipPath>{member.workspaceRoot}</TooltipPath>}
                    >
                      {member.workspaceRoot}
                    </SharedTooltipTrigger>
                    <div className="shrink-0">{checkoutControls(member)}</div>
                  </div>
                ))}
              </div>
            ) : null}
          </SettingsRow>
        );
      })}
    </SettingsSection>
  );
  const checkoutCount = group.memberProjects.length;

  return (
    <>
      <SettingsPageContainer className="max-w-[688px]">
        {header}
        <SettingsSection id="project-overview" title={gt`Project`}>
          {!canEditGroup ? (
            <p className="px-3 py-2 text-body text-muted-foreground sm:px-4">
              {group.memberProjects.length > 1
                ? gt`Shared settings require permission to change every checkout in this group.`
                : gt`This connection cannot change this project.`}
            </p>
          ) : null}
          <SettingsRow
            title={gt`Name`}
            description={gt`Shared name for this project in the sidebar and thread lists.`}
            resetAction={
              canResetScratchTitle ? (
                <SettingResetButton
                  ariaLabel={gt`Reset project name to default`}
                  disabled={!canEditGroup}
                  onClick={() =>
                    void updateAllMembers(
                      { title: SCRATCH_PROJECT_TITLE },
                      gt`Failed to rename project`,
                    )
                  }
                />
              ) : null
            }
            control={
              <Input
                key={`${group.projectKey}:${group.displayName}`}
                size="settings"
                className="w-full sm:w-50"
                aria-label={gt`Project name`}
                disabled={!canEditGroup}
                defaultValue={group.displayName}
                onChange={() => {
                  projectNameEditedRef.current = true;
                }}
                onBlur={(event) => {
                  const wasEdited = projectNameEditedRef.current;
                  projectNameEditedRef.current = false;
                  void renameGroup(event.currentTarget, wasEdited);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            }
          />
          <SettingsRow
            title={gt`Project icon`}
            description={
              projectIcon?.kind === "lucide" ? (
                <Tooltip>
                  <TooltipTrigger render={<span tabIndex={0} />}>{projectIcon.name}</TooltipTrigger>
                  <TooltipPopup side="top">{projectIcon.color}</TooltipPopup>
                </Tooltip>
              ) : projectIcon?.kind === "monogram" ? (
                <Tooltip>
                  <TooltipTrigger render={<span tabIndex={0} />}>{projectIcon.text}</TooltipTrigger>
                  <TooltipPopup side="top">{projectIcon.color}</TooltipPopup>
                </Tooltip>
              ) : projectIcon?.kind === "emoji" ? (
                projectIcon.emoji
              ) : (
                (faviconPath ?? gt`Automatic`)
              )
            }
            resetAction={
              group.memberProjects.some((member) => !hasDefaultProjectIcon(member)) ? (
                <SettingResetButton
                  ariaLabel={gt`Reset project icon to default`}
                  disabled={isSavingFavicon || !canEditGroup}
                  onClick={() => void setProjectIcon(defaultProjectIcon)}
                />
              ) : null
            }
            control={
              <div className="flex items-center gap-2">
                <ProjectFavicon project={group} className="size-7" />
                <Button
                  size="sm"
                  variant="secondary"
                  type="button"
                  aria-label={gt`Choose a project icon`}
                  disabled={isSavingFavicon || !canEditGroup}
                  onClick={() => setIconPickerOpen(true)}
                >
                  <SmileIcon />
                  {gt({ context: "verb, opens the project icon picker" })`Choose`}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  type="button"
                  aria-label={gt`Choose a project icon file`}
                  disabled={isSavingFavicon || !canEditGroup}
                  onClick={() => setFaviconPickerOpen(true)}
                >
                  <UploadIcon />
                  {gt({ context: "verb, uploads a project icon file" })`Upload`}
                </Button>
              </div>
            }
          />
        </SettingsSection>
        {checkoutChoices}
        <ProjectActionsSettings />
        <ProjectRepositoriesSettings members={group.memberProjects} />
        <ProjectWorktreeLayoutSettings members={group.memberProjects} />
        <ProjectDefaultsSettings category="project" />
        {canOrganize ? (
          <SettingsSection title={gt`Organization`}>
            <SettingsRow
              title={gt`Pin`}
              description={gt`Pinned projects come first in project pickers.`}
              control={
                <Switch
                  checked={group.pinned}
                  disabled={isOrganizing}
                  onCheckedChange={(checked) =>
                    void organize(
                      { pinned: Boolean(checked) },
                      checked ? gt`Failed to pin project` : gt`Failed to unpin project`,
                    )
                  }
                  aria-label={gt`Pin project`}
                />
              }
            />
            <SettingsRow
              title={gt`Archive`}
              description={
                group.archived
                  ? gt`Hidden from project pickers. Threads and files are kept.`
                  : gt`Hides the project from project pickers. Threads and files are kept.`
              }
              control={
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={isOrganizing}
                  onClick={() =>
                    void organize(
                      { archived: !group.archived },
                      group.archived
                        ? gt`Failed to unarchive project`
                        : gt`Failed to archive project`,
                    )
                  }
                >
                  {group.archived
                    ? gt`Unarchive`
                    : gt({ context: "verb, archives a project" })`Archive`}
                </Button>
              }
            />
          </SettingsSection>
        ) : null}
        <SettingsSection title={gt`Danger`}>
          <SettingsRow
            title={
              hasOtherMembers ? gt`Remove checkout` : gt`Remove ${{ project: group.displayName }}`
            }
            description={
              hasOtherMembers
                ? gt`Removes the selected machine's checkout and deletes its threads. Files on disk stay.`
                : gt`${plural(
                    { count: checkoutCount },
                    {
                      one: part`Removes the project and its ${{ count: checkoutCount }} checkout and deletes its threads. Files on disk stay.`,
                      other: part`Removes the project and its ${{ count: checkoutCount }} checkouts and deletes its threads. Files on disk stay.`,
                    },
                  )}`
            }
            control={
              <Button
                size="sm"
                variant="destructive"
                disabled={!canEditGroup}
                onClick={() => void removeMembers(group.memberProjects)}
              >
                <Trash2Icon />
                {hasOtherMembers ? gt`Remove checkout` : gt`Remove project`}
              </Button>
            }
          />
        </SettingsSection>
      </SettingsPageContainer>

      <ProjectFaviconPickerDialog
        key={`${filePickerProject.environmentId}:${filePickerProject.workspaceRoot}:${faviconPickerOpen}`}
        cwd={filePickerProject.workspaceRoot}
        environmentId={filePickerProject.environmentId}
        onOpenChange={setFaviconPickerOpen}
        {...(pickProjectFavicon
          ? { onPickExternal: () => pickProjectFavicon(filePickerProject.workspaceRoot) }
          : {})}
        onSelect={(path) => void setProjectIcon({ faviconPath: path, projectIcon: null })}
        open={faviconPickerOpen && canEditGroup}
        projectName={group.displayName}
      />
      {iconPickerOpen && canEditGroup ? (
        <Suspense fallback={null}>
          <ProjectIconPickerDialog
            current={projectIcon}
            projectName={group.title}
            open
            onOpenChange={setIconPickerOpen}
            onSelect={(icon) => void setProjectIcon({ faviconPath: null, projectIcon: icon })}
          />
        </Suspense>
      ) : null}
    </>
  );
}
