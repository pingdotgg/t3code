import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useComposerMenuState } from "../chat/useComposerMenuState";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts/settings";
import { useEnvironmentsWithScope } from "../../state/session";
import { useProjectGroupUpdate, type ProjectGroupUpdate } from "../../hooks/useProjectGroupUpdate";
import { useRemoveProjectMembers } from "../../hooks/useRemoveProjectMembers";
import { Navigate, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { MoreVertical, PencilIcon, Trash2Icon } from "lucide-react";
import { lazy, Suspense, useRef, useState, type ReactNode } from "react";
import { T, useGT, useMessages } from "gt-react";

import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import { SCRATCH_PROJECT_TITLE } from "@t3tools/client-runtime/state/scratch-project-title";
import {
  PROJECT_GROUPING_MODE_LABELS,
  withProjectGroupingOverride,
  type SidebarProjectGroupMember,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { refreshProjectFaviconUrl } from "../../state/assets";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { saveIconShade, projectColorKey } from "../../iconColorStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { StartTruncatedPath } from "../StartTruncatedPath";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import {
  canPickExternalProjectFavicon,
  ProjectFaviconPickerDialog,
} from "./ProjectFaviconPickerDialog";
import { ProjectActionsSettings } from "./ProjectActionsSettings";
import { projectOverridesByPage } from "./projectOverrides";
import { ProjectMachineNote } from "./ProjectMachineNote";
import { ProjectMenuItems } from "./ProjectMenuItems";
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
import { SaveMark, useSaveFeedback } from "./SaveFeedback";
import { useSettingsDetail } from "./SettingsDetail";
import {
  rememberedSettingsListQuery,
  rememberSettingsListRow,
  settingsListRowRef,
} from "./settingsListReturn";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsInset } from "./SettingsInset";
import { SettingsItem } from "./SettingsItem";
import { SettingsNote } from "./SettingsNote";
import { SETTINGS_NAV_LABELS } from "./settingsSearch";
import { SETTINGS_SECTION_ICONS } from "./settingsSectionIcons";
import {
  settingsScopeCheckoutLabel,
  settingsScopeEnvironmentLabel,
  settingsScopeProjectMachines,
} from "./settingsScopeAxis";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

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
                  ? (thrownErrorMessage(error, m) ?? error.message)
                  : gt`An error occurred.`,
            }),
          );
        });
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label={gt`Grouping rule for ${{ path: member.workspaceRoot }} on ${{
          environment: member.environmentLabel
            ? `${member.environmentLabel} (${member.environmentId})`
            : member.environmentId,
        }}`}
      >
        <SelectValue>
          {selection === "inherit" ? gt`Default` : m(PROJECT_GROUPING_MODE_LABELS[selection])}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem hideIndicator value="inherit">
          {gt`Default (${{ mode: m(PROJECT_GROUPING_MODE_LABELS[globalMode]) }})`}
        </SelectItem>
        <SelectItem hideIndicator value="repository">
          {m(PROJECT_GROUPING_MODE_LABELS.repository)}
        </SelectItem>
        <SelectItem hideIndicator value="repository_path">
          {m(PROJECT_GROUPING_MODE_LABELS.repository_path)}
        </SelectItem>
        <SelectItem hideIndicator value="separate">
          {m(PROJECT_GROUPING_MODE_LABELS.separate)}
        </SelectItem>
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
}: {
  projectKey: string;
  environmentId?: EnvironmentId | null;
  checkoutKey?: string | null;
  unavailable?: ReactNode;
}) {
  const gt = useGT();
  const groups = useSettingsProjectGroups();
  const pathname = useLocation({ select: (location) => location.pathname });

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
  if (successor) {
    return (
      <Navigate
        to={pathname}
        search={{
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

  if (!selected || members.length === 0) {
    return (
      <SettingsPageContainer>
        <SettingsEmpty>
          {selected
            ? gt`This checkout is no longer available in the selected project and environment.`
            : gt`This project is no longer available.`}
        </SettingsEmpty>
      </SettingsPageContainer>
    );
  }
  const scopedGroup = scopeProjectSettingsGroup(selected, members);
  return (
    <ProjectDetail
      key={`${selected.projectKey}:${environmentId ?? "all"}:${checkoutKey ?? "all"}`}
      group={scopedGroup}
      allMembers={selected.memberProjects}
      machine={environmentId}
      checkoutKey={checkoutKey}
    />
  );
}

function ProjectDetail({
  group,
  allMembers,
  machine,
  checkoutKey,
}: {
  group: SidebarProjectSnapshot;
  /** Pin and archive belong to the whole project, even when one machine is picked. */
  allMembers: ReadonlyArray<SidebarProjectGroupMember>;
  machine: EnvironmentId | null;
  checkoutKey: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate({ from: "/settings" });
  const router = useRouter();
  const isViewingGroup = () =>
    router.state.location.pathname === "/settings/projects" &&
    router.state.location.search.project === group.projectKey;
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
  const removeProjectMembers = useRemoveProjectMembers();
  const projectNameEditedRef = useRef(false);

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

  const { updateProjectGroup } = useProjectGroupUpdate();
  const updateAllMembers = (
    input: ProjectGroupUpdate | ((member: SidebarProjectGroupMember) => ProjectGroupUpdate),
    failureTitle: string,
  ) => updateProjectGroup(group.memberProjects, input, failureTitle);
  const nameSave = useSaveFeedback();
  const saveName = (title: string) => {
    const saved = updateAllMembers({ title }, gt`Failed to rename project`).then(
      (result) => result._tag === "Success",
    );
    nameSave.track(saved);
  };

  const renameGroup = (input: HTMLInputElement, wasEdited: boolean) => {
    const title = input.value.trim();
    if (!title) {
      input.value = group.displayName;
      toastManager.add({ type: "warning", title: gt`Project title cannot be empty` });
      return;
    }
    if (!projectGroupTitleNeedsUpdate(group.memberProjects, title, wasEdited)) return;
    saveName(title);
  };

  const [faviconPickerOpen, setFaviconPickerOpen] = useComposerMenuState(!canEditGroup);
  const [iconPickerOpen, setIconPickerOpen] = useComposerMenuState(!canEditGroup);
  const [isSavingFavicon, setIsSavingFavicon] = useState(false);
  const savingFaviconRef = useRef(false);
  const setProjectIcon = async (input: Parameters<typeof updateAllMembers>[0], hex?: string) => {
    if (savingFaviconRef.current) return;
    savingFaviconRef.current = true;
    setIsSavingFavicon(true);
    const result = await updateAllMembers(input, gt`Failed to update project icon`);
    if (result._tag === "Success") {
      saveIconShade(
        group.memberProjects.map(projectColorKey),
        typeof input === "function" ? null : input.projectIcon,
        hex,
      );
    }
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

  const openCheckout =
    checkoutKey !== null && group.memberProjects.length < allMembers.length
      ? group.memberProjects[0]!
      : null;
  // A checkout goes back to the project as it was opened: for one machine, or for all of them.
  const listedMachine =
    openCheckout && rememberedSettingsListQuery("checkouts") !== machine ? null : machine;
  useSettingsDetail(
    openCheckout ? settingsScopeCheckoutLabel(openCheckout, allMembers) : group.displayName,
    () =>
      navigate({
        to: "/settings/projects",
        search: {
          project: openCheckout ? group.projectKey : undefined,
          machine: listedMachine ?? undefined,
          checkout: undefined,
        },
      }),
    openCheckout ? group.displayName : undefined,
  );
  const removeMembers = async (members: ReadonlyArray<SidebarProjectGroupMember>) => {
    if ((await removeProjectMembers(members, group, allMembers)) && isViewingGroup()) {
      void navigate({
        to: "/settings/projects",
        search: { project: undefined, machine: listedMachine ?? undefined, checkout: undefined },
        replace: true,
      });
    }
  };

  const settingsOf = (id: EnvironmentId) => environmentById.get(id)?.serverConfig?.settings;
  const elsewhere = projectOverridesByPage(group.memberProjects, settingsOf, m).filter(
    (page) => page.to !== "/settings/projects" && (page.common || page.changed.length > 0),
  );
  const firstMember = group.memberProjects[0]!;
  const machines = settingsScopeProjectMachines(group, environments).join(", ");
  const place = hasMultipleCheckouts
    ? gt`${{ count: group.memberProjects.length }} checkouts on ${{ machines }}`
    : environments.length > 1
      ? `${machines}, ${firstMember.workspaceRoot}`
      : firstMember.workspaceRoot;
  const hasOwnIcon = group.memberProjects.some((member) => !hasDefaultProjectIcon(member));

  return (
    <>
      <SettingsPageContainer>
        <div className="space-y-4">
          <header
            id="project-overview"
            role="group"
            aria-label={group.displayName}
            tabIndex={-1}
            data-settings-detail-title=""
            className="flex min-h-8 items-start gap-4 outline-none"
          >
            <Menu>
              <SharedTooltipTrigger
                render={
                  <MenuTrigger
                    disabled={isSavingFavicon || !canEditGroup}
                    render={
                      <button
                        type="button"
                        aria-label={gt`Change project icon`}
                        className="flex size-14 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-border/60 outline-none transition-colors hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent"
                      />
                    }
                  />
                }
                label={gt`Change icon`}
              >
                <ProjectFavicon project={group} className="size-8" />
              </SharedTooltipTrigger>
              <MenuPopup align="start">
                <MenuItem onClick={() => setIconPickerOpen(true)}>
                  <T>Choose icon</T>
                </MenuItem>
                <MenuItem onClick={() => setFaviconPickerOpen(true)}>
                  <T>Choose image file</T>
                </MenuItem>
                {hasOwnIcon ? (
                  <>
                    <MenuSeparator />
                    <MenuItem onClick={() => void setProjectIcon(defaultProjectIcon)}>
                      <T>Use automatic icon</T>
                    </MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            </Menu>
            <div className="min-w-0 flex-1">
              <div className="group/name flex min-w-0 items-center gap-1.5">
                <h1 className="flex min-w-0">
                  <input
                    key={`${group.projectKey}:${group.displayName}`}
                    dir="auto"
                    className="-mx-1.5 field-sizing-content max-w-full min-w-0 truncate rounded-md bg-transparent px-1.5 text-2xl font-semibold tracking-tight text-foreground outline-none transition-colors enabled:hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    aria-label={gt`Project name`}
                    disabled={!canEditGroup}
                    defaultValue={group.displayName}
                    onChange={() => {
                      projectNameEditedRef.current = true;
                    }}
                    onBlur={(event) => {
                      const wasEdited = projectNameEditedRef.current;
                      projectNameEditedRef.current = false;
                      renameGroup(event.currentTarget, wasEdited);
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Escape" && projectNameEditedRef.current) {
                        event.preventDefault();
                        event.stopPropagation();
                        projectNameEditedRef.current = false;
                        event.currentTarget.value = group.displayName;
                      }
                      if (event.key === "Enter") event.currentTarget.blur();
                    }}
                  />
                </h1>
                {canEditGroup && nameSave.status === "idle" ? (
                  <PencilIcon
                    aria-hidden
                    className="ms-1 size-3 shrink-0 text-muted-foreground group-focus-within/name:invisible"
                  />
                ) : null}
                <SaveMark status={nameSave.status} />
              </div>
              <p
                dir={hasMultipleCheckouts ? undefined : "ltr"}
                className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
              >
                {place}
              </p>
            </div>
            <Menu>
              <SharedTooltipTrigger
                render={
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost-muted"
                        aria-label={gt`More actions for ${{ name: group.displayName }}`}
                      />
                    }
                  />
                }
                label={gt`More actions`}
              >
                <MoreVertical />
              </SharedTooltipTrigger>
              <MenuPopup align="end">
                {canResetScratchTitle ? (
                  <MenuItem
                    disabled={!canEditGroup}
                    onClick={() => saveName(SCRATCH_PROJECT_TITLE)}
                  >
                    <T>Use the default name</T>
                  </MenuItem>
                ) : null}
                <ProjectMenuItems
                  group={group}
                  allMembers={allMembers}
                  onRemove={() => void removeMembers(group.memberProjects)}
                />
              </MenuPopup>
            </Menu>
          </header>
          {machine !== null && !openCheckout && group.memberProjects.length < allMembers.length ? (
            <ProjectMachineNote
              machine={machine}
              shows="project"
              onShowAll={() =>
                void navigate({
                  to: "/settings/projects",
                  search: { project: group.projectKey, machine: undefined, checkout: undefined },
                })
              }
            />
          ) : null}
          {!canEditGroup ? (
            <SettingsNote>
              {hasMultipleCheckouts
                ? gt`Shared settings require permission to change every checkout in this group.`
                : gt`This connection cannot change this project.`}
            </SettingsNote>
          ) : null}
          {group.archived ? (
            <SettingsNote>
              <T>
                This project is archived, so project pickers leave it out. Its threads and files are
                kept.
              </T>
            </SettingsNote>
          ) : null}
        </div>
        <ProjectDefaultsSettings category="project" />
        <ProjectActionsSettings />
        <ProjectRepositoriesSettings members={group.memberProjects} />
        <ProjectWorktreeLayoutSettings members={group.memberProjects} />
        {hasMultipleCheckouts ? (
          <SettingsSection
            title={gt`Checkouts`}
            description={gt`Open one to give it its own settings. Grouping decides which checkouts the sidebar shows together.`}
          >
            {group.memberProjects.map((member) => {
              const environment = environmentById.get(member.environmentId);
              return (
                <SettingsItem
                  key={member.physicalProjectKey}
                  ref={settingsListRowRef("checkouts", member.physicalProjectKey)}
                  openLabel={gt`Open checkout ${{ path: member.workspaceRoot }}`}
                  onOpen={() => {
                    rememberSettingsListRow("checkouts", member.physicalProjectKey, machine ?? "");
                    void navigate({
                      to: "/settings/projects",
                      search: {
                        project: group.projectKey,
                        machine: member.environmentId,
                        checkout: member.physicalProjectKey,
                      },
                    });
                  }}
                  icon={
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
                    />
                  }
                  name={
                    environment
                      ? settingsScopeEnvironmentLabel(environment, environments)
                      : (member.environmentLabel ?? gt`Environment`)
                  }
                  detail={
                    <StartTruncatedPath
                      path={member.workspaceRoot}
                      className="block @max-[32rem]/settings-item:whitespace-normal @max-[32rem]/settings-item:[overflow-wrap:anywhere]"
                    />
                  }
                  actions={
                    <>
                      <div className="w-52 max-sm:w-36">
                        <CheckoutGroupingSelect member={member} />
                      </div>
                      <SharedTooltipTrigger
                        render={
                          <Button
                            size="icon-sm"
                            variant="ghost-destructive"
                            disabled={!editableIds.has(member.environmentId)}
                            onClick={() => void removeMembers([member])}
                            aria-label={gt`Remove checkout ${{ path: member.workspaceRoot }}`}
                          />
                        }
                        label={gt`Remove checkout`}
                      >
                        <Trash2Icon />
                      </SharedTooltipTrigger>
                    </>
                  }
                />
              );
            })}
          </SettingsSection>
        ) : null}
        <SettingsSection
          title={gt`More for this project`}
          description={gt`These pages can hold a different choice for this project. Everything else follows your shared settings.`}
        >
          {elsewhere.map(({ to, changed }) => {
            const Icon = SETTINGS_SECTION_ICONS[to];
            const label = m(SETTINGS_NAV_LABELS[to]);
            return (
              <SettingsItem
                key={to}
                icon={<Icon />}
                name={label}
                detail={
                  changed.length > 0 ? gt`Changed: ${{ settings: changed.join(", ") }}` : undefined
                }
                onOpen={() => void navigate({ to })}
              />
            );
          })}
        </SettingsSection>
        {hasMultipleCheckouts ? null : (
          <SettingsSection title={gt`Sidebar`}>
            <SettingsRow
              title={gt`Grouping`}
              description={gt`Whether other checkouts of the same repository share one entry with this one.`}
              status={
                allMembers.length > 1 ? undefined : (
                  <T>This checkout has its own sidebar entry now.</T>
                )
              }
              control={<CheckoutGroupingSelect member={firstMember} />}
            >
              {allMembers.length > 1 ? (
                <SettingsInset className="mt-3">
                  <p className="text-xs text-muted-foreground">
                    <T>Sharing one sidebar entry now</T>
                  </p>
                  <ul className="space-y-3">
                    {allMembers.map((member) => {
                      const environment = environmentById.get(member.environmentId);
                      return (
                        <li
                          key={member.physicalProjectKey}
                          className="flex min-w-0 items-center gap-2.5"
                        >
                          <span className="shrink-0 text-muted-foreground [&>svg]:size-4">
                            <EnvironmentMachineIcon
                              aria-hidden
                              kind={resolveEnvironmentMachineKind(
                                environment?.serverConfig ?? null,
                              )}
                            />
                          </span>
                          <div className="min-w-0 text-sm">
                            <bdi>
                              {environment
                                ? settingsScopeEnvironmentLabel(environment, environments)
                                : (member.environmentLabel ?? gt`Environment`)}
                            </bdi>
                            <StartTruncatedPath
                              path={member.workspaceRoot}
                              className="block text-xs text-muted-foreground max-sm:whitespace-normal max-sm:[overflow-wrap:anywhere]"
                            />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </SettingsInset>
              ) : null}
            </SettingsRow>
          </SettingsSection>
        )}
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
            colorKey={projectColorKey(group)}
            projectName={group.title}
            open
            onOpenChange={setIconPickerOpen}
            onSelect={(icon, hex) =>
              void setProjectIcon({ faviconPath: null, projectIcon: icon }, hex)
            }
          />
        </Suspense>
      ) : null}
    </>
  );
}
