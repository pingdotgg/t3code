import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { T, useGT } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { SearchField } from "../../components/ui/SearchField";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import * as Dialog from "../../components/ui/Dialog";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveProjectGroupLabel,
  type ProjectGroup,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Platform, Pressable, type TextInputInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { MenuAction } from "@react-native-menu/menu";

import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { projectEnvironment } from "../../state/projects";
import { useThreadShells } from "../../state/entities";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  clearComposerDraft,
  composerDraftsAtom,
  findNewTaskDraftKeys,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { ProjectRepositoriesSection } from "./ProjectRepositoriesSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { leaveSettingsPage } from "./settings-navigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { DEFAULT_SETTINGS_PAGE } from "../layout/workspace/workspace-tab-navigation";
import { readUnloadedThreadCount } from "../../state/olderSettledShelf";
import { m } from "../../i18n/messages";

type SettingsProjectOverviewRouteParams = {
  readonly projectKey?: string;
};

export function SettingsProjectOverviewRouteScreen(
  props?: Partial<StaticScreenProps<SettingsProjectOverviewRouteParams | undefined>>,
) {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const [isRemoving, setIsRemoving] = useState(false);
  const [searchText, setSearchText] = useState("");
  const searchInputRef = useRef<TextInputInstance>(null);
  const removalPending = useRef(false);
  const startRemoval = () => {
    if (removalPending.current) return false;
    removalPending.current = true;
    return true;
  };
  const finishRemoval = () => {
    removalPending.current = false;
    setIsRemoving(false);
  };
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const {
    availableTargets,
    selectedTargets,
    projectGroups,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
    getSelectedProjectKey,
  } = useSettingsEnvironmentFilter();
  const routeProjectKey = props?.route?.params?.projectKey ?? null;
  const appliedRouteProjectRef = useRef<{
    readonly key: string;
    readonly resolved: boolean;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- selects a project requested via route params from Home or Thread, upgrading once grouped projects load
  useEffect(() => {
    if (routeProjectKey === null) {
      appliedRouteProjectRef.current = null;
      return;
    }
    const applied = appliedRouteProjectRef.current;
    const matched =
      projectGroups.find((entry) => entry.key === routeProjectKey) ??
      projectGroups.find((entry) =>
        entry.members.some(
          (member) => `${member.project.environmentId}:${member.project.id}` === routeProjectKey,
        ),
      );
    if (applied?.key === routeProjectKey) {
      if (applied.resolved || !matched || getSelectedProjectKey() !== routeProjectKey) return;
      appliedRouteProjectRef.current = { key: routeProjectKey, resolved: true };
      selectProject(matched.key);
      return;
    }
    appliedRouteProjectRef.current = { key: routeProjectKey, resolved: matched !== undefined };
    selectProject(matched?.key ?? routeProjectKey);
  }, [getSelectedProjectKey, projectGroups, routeProjectKey, selectProject]);
  // The filter can move to another project while a removal is still running.
  const finishProjectRemoval = (projectKey: string | null) => {
    if (getSelectedProjectKey() !== projectKey) return;
    if (navigation.isFocused())
      leaveSettingsPage(navigation, workspaceHasColumns(), DEFAULT_SETTINGS_PAGE);
    // Otherwise the filter keeps pointing at the removed project as an unavailable one.
    selectProject(null);
  };
  const group = projectGroups.find((entry) => entry.key === selectedProjectKey);
  const selectedEnvironmentIds = new Set(selectedTargets.map((entry) => entry.environmentId));
  const members =
    group?.members
      .map((entry) => entry.project)
      .filter((project) => selectedEnvironmentIds.has(project.environmentId)) ?? [];
  const startNewThreadInProject = (project: EnvironmentProject) => {
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          requestId: uuidv4(),
          environmentId: String(project.environmentId),
          projectId: String(project.id),
          title: project.title,
        },
      },
    });
  };

  return (
    <SettingsScreen
      title={gt("Projects")}
      menus={[environmentMenu]}
      actions={
        availableTargets.length > 0
          ? [
              {
                accessibilityLabel: gt("Add project"),
                icon: "plus",
                onPress: () => navigation.dispatch(StackActions.push("AddProject")),
              },
            ]
          : []
      }
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedProjectKey === null ? (
          <ProjectsDirectoryContent
            groups={selectableProjectGroups}
            connectedTargets={availableTargets}
            selectedEnvironmentIds={selectedEnvironmentIds}
            searchText={searchText}
            onSearchTextChange={setSearchText}
            searchInputRef={searchInputRef}
            onSelectProject={selectProject}
            onNewThread={startNewThreadInProject}
            onAddProject={() => navigation.dispatch(StackActions.push("AddProject"))}
          />
        ) : !group || members.length === 0 ? (
          <View className="gap-4 px-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Show all projects")}
              onPress={() => selectProject(null)}
              className="flex-row items-center gap-1.5 self-start rounded-full bg-subtle px-3 py-1.5 active:opacity-70"
            >
              <SymbolView
                name="chevron.left"
                size={13}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
              <Text className="text-sm font-t3-medium text-foreground">
                <T>All projects</T>
              </Text>
            </Pressable>
            <Text className="text-base text-foreground-muted">
              <T>
                This project has no checkout on the selected connected environments. Change the
                filter above or pick another project.
              </T>
            </Text>
          </View>
        ) : (
          <ProjectOverviewContent
            key={`${selectedProjectKey}:${members.map((member) => member.id).join(",")}`}
            members={members}
            group={group}
            connectedTargets={availableTargets}
            environments={selectedTargets}
            hasOtherMembers={members.length < (group?.members.length ?? 0)}
            isRemoving={isRemoving}
            setIsRemoving={setIsRemoving}
            startRemoval={startRemoval}
            finishRemoval={finishRemoval}
            projectKey={selectedProjectKey}
            onBackToAllProjects={() => selectProject(null)}
            onNewThread={() => startNewThreadInProject(members[0]!)}
            onProjectRemoved={finishProjectRemoval}
          />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function ProjectsDirectoryContent(props: {
  readonly groups: readonly ProjectGroup[];
  readonly connectedTargets: readonly SettingsTarget[];
  readonly selectedEnvironmentIds: ReadonlySet<string>;
  readonly searchText: string;
  readonly onSearchTextChange: (value: string) => void;
  readonly searchInputRef: RefObject<TextInputInstance | null>;
  readonly onSelectProject: (projectKey: string) => void;
  readonly onNewThread: (project: EnvironmentProject) => void;
  readonly onAddProject: () => void;
}) {
  const gt = useGT();
  const threads = useThreadShells();
  const organizeProject = useAtomCommand(projectEnvironment.update, {
    label: "project update",
    reportFailure: true,
  });
  const threadCountByProjectKey = (() => {
    const counts = new Map<string, number>();
    for (const thread of threads) {
      if (thread.archivedAt !== null) continue;
      const key = `${thread.environmentId}:${thread.projectId}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  })();

  const query = props.searchText.trim().toLocaleLowerCase();
  const visibleGroups =
    query.length === 0
      ? props.groups
      : props.groups.filter((group) => {
          if (group.label.toLocaleLowerCase().includes(query)) return true;
          return group.members.some(
            (member) =>
              member.project.title.toLocaleLowerCase().includes(query) ||
              member.project.workspaceRoot.toLocaleLowerCase().includes(query),
          );
        });

  const pinnedGroups = visibleGroups.filter((group) => group.pinned && !group.archived);
  const activeGroups = visibleGroups.filter((group) => !group.pinned && !group.archived);
  const archivedGroups = visibleGroups.filter((group) => group.archived);

  const organizeGroup = async (
    group: ProjectGroup,
    input: { readonly pinned?: boolean; readonly archived?: boolean },
  ) => {
    for (const member of group.members) {
      if (!readEnvironmentScope(member.project.environmentId, AuthOrchestrationOperateScope)) {
        Dialog.alert(
          gt("Failed to update project"),
          gt("This connection can no longer change it."),
        );
        return;
      }
      const result = await organizeProject({
        environmentId: member.project.environmentId,
        input: { projectId: member.project.id, ...input },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          Dialog.alert(
            gt('Failed to update "{project}"', { project: member.project.title }),
            error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : gt("An error occurred."),
          );
        }
        return;
      }
    }
  };

  if (props.groups.length === 0) {
    return (
      <EmptyState
        title={gt("No projects yet")}
        detail={
          props.connectedTargets.length > 0
            ? gt("Add a project folder or repository to start creating threads.")
            : gt("Connect an environment to view and manage its projects.")
        }
        actionLabel={props.connectedTargets.length > 0 ? gt("Add project") : undefined}
        onAction={props.connectedTargets.length > 0 ? props.onAddProject : undefined}
        variant="plain"
      />
    );
  }

  const renderSection = (title: string, groups: readonly ProjectGroup[]) => {
    if (groups.length === 0) return null;
    return (
      <SettingsSection title={title}>
        {groups.map((group, index) => {
          const members = group.members
            .map((entry) => entry.project)
            .filter((project) => props.selectedEnvironmentIds.has(project.environmentId));
          const representative = members[0] ?? group.representative;
          const displayName = deriveProjectGroupLabel({
            groupKey: group.key,
            representative,
            members: members.length > 0 ? members : group.members.map((entry) => entry.project),
          });
          const threadCount = group.members.reduce(
            (sum, member) =>
              sum +
              (threadCountByProjectKey.get(
                `${member.project.environmentId}:${member.project.id}`,
              ) ?? 0),
            0,
          );
          const canOrganize = group.members.every((member) => {
            const target = props.connectedTargets.find(
              (entry) => entry.environmentId === member.project.environmentId,
            );
            return (
              target !== undefined &&
              target.serverConfig.environment.capabilities.projectOrganization === true &&
              readEnvironmentScope(member.project.environmentId, AuthOrchestrationOperateScope)
            );
          });
          const actions: MenuAction[] = [
            ...(!group.archived
              ? [
                  {
                    id: "new-thread",
                    title: gt("New thread"),
                    image: "square.and.pencil",
                  },
                ]
              : []),
            {
              id: "manage",
              title: gt("Project settings"),
              image: "gearshape",
            },
            ...(canOrganize
              ? [
                  {
                    id: "toggle-pin",
                    title: group.pinned ? gt("Unpin project") : gt("Pin project"),
                    image: group.pinned ? "pin.slash" : "pin",
                  },
                  {
                    id: "toggle-archive",
                    title: group.archived ? gt("Unarchive project") : gt("Archive project"),
                    image: "archivebox",
                  },
                ]
              : []),
          ];
          const pathSummary =
            members.length > 1
              ? gt("{count, plural, other {{count} checkouts}}", { count: members.length })
              : representative.workspaceRoot;
          const subtitle =
            threadCount > 0
              ? gt("{count, plural, one {{count} thread} other {{count} threads}} · {path}", {
                  count: threadCount,
                  path: pathSummary,
                })
              : pathSummary;

          return (
            <View key={group.key} className={cn(index > 0 && "border-t border-border-subtle")}>
              <Menu
                accessibilityLabel={gt("{project} project actions", { project: displayName })}
                actions={actions}
                shouldOpenOnLongPress
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "new-thread") props.onNewThread(representative);
                  if (nativeEvent.event === "manage") props.onSelectProject(group.key);
                  if (nativeEvent.event === "toggle-pin")
                    void organizeGroup(group, { pinned: !group.pinned });
                  if (nativeEvent.event === "toggle-archive")
                    void organizeGroup(group, { archived: !group.archived });
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={displayName}
                  accessibilityHint={gt("Opens project settings. Long press for quick actions.")}
                  onPress={() => props.onSelectProject(group.key)}
                  className="flex-row items-center gap-3 px-4 py-3.5 active:opacity-70"
                >
                  <ProjectFavicon
                    environmentId={representative.environmentId}
                    faviconPath={representative.faviconPath}
                    projectIcon={representative.projectIcon}
                    size={26}
                    projectTitle={representative.title}
                    workspaceRoot={representative.workspaceRoot}
                  />
                  <View className="min-w-0 flex-1">
                    <View className="flex-row items-center gap-1.5">
                      <Text
                        className="min-w-0 shrink text-base font-t3-semibold text-foreground"
                        numberOfLines={1}
                      >
                        {displayName}
                      </Text>
                      {group.pinned ? (
                        <SymbolView
                          name="pin"
                          size={11}
                          tintColorClassName="accent-icon-muted"
                          type="monochrome"
                        />
                      ) : null}
                    </View>
                    <Text
                      className="text-xs leading-snug text-foreground-muted"
                      ellipsizeMode="middle"
                      numberOfLines={1}
                    >
                      {subtitle}
                    </Text>
                  </View>
                  {!group.archived ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt("New thread in {project}", { project: displayName })}
                      hitSlop={6}
                      onPress={() => props.onNewThread(representative)}
                      className="h-9 w-9 items-center justify-center rounded-full bg-subtle active:opacity-70"
                    >
                      <SymbolView
                        name="plus"
                        size={16}
                        tintColorClassName="accent-foreground"
                        type="monochrome"
                      />
                    </Pressable>
                  ) : null}
                  <SymbolView
                    name="chevron.right"
                    size={14}
                    tintColorClassName="accent-chevron"
                    type="monochrome"
                  />
                </Pressable>
              </Menu>
            </View>
          );
        })}
      </SettingsSection>
    );
  };

  return (
    <>
      <View className="flex-row items-center">
        <SearchField
          inputRef={props.searchInputRef}
          autoFocus={false}
          accessibilityLabel={gt("Search projects")}
          clearAccessibilityLabel={gt("Clear search")}
          placeholder={gt("Search projects")}
          value={props.searchText}
          onChangeText={props.onSearchTextChange}
        />
      </View>
      {visibleGroups.length === 0 ? (
        <EmptyState
          title={gt("No matching projects")}
          detail={gt("Try a different project name or workspace path.")}
          actionLabel={gt("Clear search")}
          onAction={() => props.onSearchTextChange("")}
          variant="plain"
        />
      ) : (
        <>
          {renderSection(gt("Pinned"), pinnedGroups)}
          {renderSection(gt("Projects"), activeGroups)}
          {renderSection(gt("Archived"), archivedGroups)}
        </>
      )}
    </>
  );
}

function ProjectOverviewContent(props: {
  readonly members: readonly EnvironmentProject[];
  /** Pin and archive belong to the whole project, even when the filter picks one machine. */
  readonly group: ProjectGroup;
  readonly connectedTargets: readonly SettingsTarget[];
  readonly environments: readonly SettingsTarget[];
  readonly hasOtherMembers: boolean;
  readonly isRemoving: boolean;
  readonly setIsRemoving: (isRemoving: boolean) => void;
  readonly startRemoval: () => boolean;
  readonly finishRemoval: () => void;
  readonly projectKey: string | null;
  readonly onBackToAllProjects: () => void;
  readonly onNewThread: () => void;
  readonly onProjectRemoved: (projectKey: string | null) => void;
}) {
  const gt = useGT();
  const { isRemoving, setIsRemoving, startRemoval, finishRemoval } = props;
  const representative = props.members[0]!;
  const displayName = deriveProjectGroupLabel({
    groupKey: props.group.key,
    representative,
    members: props.members,
  });
  const [draftName, setDraftName] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const threads = useThreadShells();
  const allMembers = props.group.members.map((member) => member.project);
  const removableEnvironments = useEnvironmentsWithScope(allMembers, AuthOrchestrationOperateScope);
  const canRemoveGroup = props.members.every((member) =>
    removableEnvironments.has(member.environmentId),
  );
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update, {
    label: "project name update",
    reportFailure: true,
  });
  const organizeProject = useAtomCommand(projectEnvironment.update, {
    label: "project update",
    reportFailure: true,
  });
  const [isOrganizing, setIsOrganizing] = useState(false);
  const memberTargets = allMembers.map((member) =>
    props.connectedTargets.find((entry) => entry.environmentId === member.environmentId),
  );
  const offline = memberTargets.some((target) => target === undefined);
  // Older servers drop pin and archive, so their projects do not offer them.
  // Offline members are checked when the write runs, so their reason can show.
  const canOrganize =
    allMembers.every(
      (member, index) =>
        memberTargets[index] === undefined || removableEnvironments.has(member.environmentId),
    ) &&
    memberTargets.every(
      (target) =>
        target === undefined ||
        target.serverConfig.environment.capabilities.projectOrganization === true,
    );
  // One machine at a time, stopping at the first failure, as web does.
  const organize = async (input: { readonly pinned?: boolean; readonly archived?: boolean }) => {
    setIsOrganizing(true);
    for (const member of allMembers) {
      if (!readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope)) {
        Dialog.alert(
          gt("Failed to update project"),
          gt("This connection can no longer change it."),
        );
        break;
      }
      const result = await organizeProject({
        environmentId: member.environmentId,
        input: { projectId: member.id, ...input },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          Dialog.alert(
            gt('Failed to update "{project}"', { project: member.title }),
            error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : gt("An error occurred."),
          );
        }
        break;
      }
    }
    setIsOrganizing(false);
  };
  const nextName = (draftName ?? displayName).trim();
  const canSave = !isSaving && nextName.length > 0 && nextName !== displayName;

  const checkRemovalAccess = (members: readonly EnvironmentProject[]) => {
    const denied = members.find(
      (member) => !readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
    );
    if (!denied) return true;
    const environment = props.environments.find(
      (entry) => entry.environmentId === denied.environmentId,
    );
    Dialog.alert(
      gt("Failed to remove project"),
      environment
        ? gt("This connection cannot change projects in {environment}.", {
            environment: environment.label,
          })
        : gt("This connection cannot change projects in this environment."),
    );
    return false;
  };

  const removeMembers = (members: readonly EnvironmentProject[]) => {
    if (!checkRemovalAccess(members) || !startRemoval()) return;
    const projectKey = props.projectKey;
    const plan = planProjectRemoval(
      {
        members: members.map((member) => ({
          ...member,
          environmentLabel: props.environments.find(
            (entry) => entry.environmentId === member.environmentId,
          )?.label,
        })),
        groupMemberCount: props.members.length,
        hasOtherMembers: props.hasOtherMembers,
        displayName,
        threads,
        unloadedThreadCount: readUnloadedThreadCount(members, threads),
      },
      m,
    );
    Dialog.confirm({
      title: plan.targetKind === "checkout" ? gt("Remove checkout") : gt("Remove project"),
      message: plan.confirmationMessage,
      confirmText: plan.targetKind === "checkout" ? gt("Remove checkout") : gt("Remove project"),
      destructive: true,
      onCancel: finishRemoval,
      onConfirm: () => {
        void (async () => {
          setIsRemoving(true);
          if (!checkRemovalAccess(members)) return;
          for (const member of members) {
            if (!checkRemovalAccess([member])) return;
            const result = await deleteProject({
              environmentId: member.environmentId,
              input: { projectId: member.id, force: true },
            });
            if (result._tag === "Failure") {
              if (!isAtomCommandInterrupted(result)) {
                const error = squashAtomCommandFailure(result);
                Dialog.alert(
                  gt('Failed to remove "{project}"', { project: member.title }),
                  error instanceof Error
                    ? (errorDisplayMessage(error, m) ?? error.message)
                    : gt("An error occurred."),
                );
              }
              return;
            }
            await waitForComposerDraftsLoaded()
              .then(() => {
                for (const draftKey of findNewTaskDraftKeys(
                  appAtomRegistry.get(composerDraftsAtom),
                  {
                    environmentId: member.environmentId,
                    projectId: member.id,
                  },
                )) {
                  clearComposerDraft(draftKey);
                }
              })
              .catch((error) => {
                console.warn("[project-removal] could not clear composer drafts", error);
              });
          }
          // Nothing is left to show once the whole project is gone.
          if (plan.targetKind === "project") props.onProjectRemoved(projectKey);
        })().finally(finishRemoval);
      },
    });
  };

  const saveName = () => {
    if (!canSave) return;
    setIsSaving(true);
    void (async () => {
      const results = await Promise.all(
        props.members.map((member) =>
          updateProject({
            environmentId: member.environmentId,
            input: { projectId: member.id, title: nextName },
          }),
        ),
      );
      setIsSaving(false);
      if (results.every((result) => result._tag !== "Failure")) setDraftName(null);
    })();
  };

  return (
    <>
      <View className="flex-row items-center justify-between gap-3 px-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Show all projects")}
          onPress={props.onBackToAllProjects}
          className="flex-row items-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 active:opacity-70"
        >
          <SymbolView
            name="chevron.left"
            size={13}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
          <Text className="text-sm font-t3-medium text-foreground">
            <T>All projects</T>
          </Text>
        </Pressable>
        {!props.group.archived ? (
          <Button label={gt("New thread")} tone="secondary" onPress={props.onNewThread} />
        ) : null}
      </View>

      <View className="flex-row items-center gap-4 px-2">
        <ProjectFavicon
          environmentId={representative.environmentId}
          projectTitle={representative.title}
          workspaceRoot={representative.workspaceRoot}
          faviconPath={representative.faviconPath}
          projectIcon={representative.projectIcon}
          size={48}
        />
        <View className="min-w-0 flex-1">
          <Text className="text-xl font-t3-semibold text-foreground" numberOfLines={2}>
            {displayName}
          </Text>
          <Text className="text-sm text-foreground-muted">
            {gt("{count, plural, one {{count} checkout} other {{count} checkouts}}", {
              count: props.members.length,
            })}
          </Text>
        </View>
      </View>

      <SettingsSection title={gt("Project")}>
        <View className="gap-3 p-4">
          <Text className="text-sm font-t3-medium text-foreground-muted">
            <T>Name</T>
          </Text>
          <View className="flex-row items-center gap-3">
            <AppTextInput
              accessibilityLabel={gt("Project name")}
              className="min-h-11 min-w-0 flex-1 rounded-xl border-continuous bg-card px-3 text-base text-foreground"
              value={draftName ?? displayName}
              onChangeText={setDraftName}
              onSubmitEditing={saveName}
              returnKeyType="done"
              editable={!isSaving}
            />
            {canSave ? (
              <Button
                label={gt("Save")}
                accessibilityHint={gt("Save project name")}
                tone="secondary"
                onPress={saveName}
              />
            ) : null}
          </View>
        </View>
      </SettingsSection>

      {canOrganize ? (
        <SettingsSection title={gt("Organize")}>
          <SettingsSwitchRow
            icon="pin"
            label={gt("Pin", { $context: "verb, keep the project at the top" })}
            subtitle={
              offline
                ? gt("Connect every machine with this project to change this.")
                : gt("Pinned projects come first in project pickers.")
            }
            value={props.group.pinned}
            disabled={isOrganizing || offline}
            onValueChange={(pinned) => void organize({ pinned })}
          />
          <SettingsActionRow
            icon="archivebox"
            label={props.group.archived ? gt("Unarchive project") : gt("Archive project")}
            description={
              props.group.archived
                ? gt("Hidden from project pickers. Threads and files are kept.")
                : gt("Hides the project from project pickers. Threads and files are kept.")
            }
            disabled={isOrganizing || offline}
            onPress={() => void organize({ archived: !props.group.archived })}
          />
        </SettingsSection>
      ) : null}

      <SettingsSection title={gt("Checkouts")}>
        {props.members.map((member, index) => {
          const environment = props.environments.find(
            (entry) => entry.environmentId === member.environmentId,
          );
          return (
            <View
              key={`${member.environmentId}:${member.id}`}
              className={index === 0 ? "gap-1 p-4" : "gap-1 border-t border-border-subtle p-4"}
            >
              <Text
                className={
                  Platform.OS === "android"
                    ? "text-base text-foreground"
                    : "text-lg text-foreground"
                }
              >
                {environment?.label ?? gt("Environment")}
              </Text>
              {environment?.displayUrl ? (
                <Text className="text-sm leading-normal text-foreground-muted">
                  {environment.displayUrl}
                </Text>
              ) : null}
              <Text className="text-sm leading-normal text-foreground-muted" selectable>
                {member.workspaceRoot}
              </Text>
              {props.members.length > 1 || props.hasOtherMembers ? (
                <RemoveCheckoutAction
                  member={member}
                  disabled={isRemoving}
                  onPress={() => removeMembers([member])}
                />
              ) : null}
            </View>
          );
        })}
      </SettingsSection>
      {props.members.map((member) => {
        const environment = props.environments.find(
          (entry) => entry.environmentId === member.environmentId,
        )?.label;
        return (
          <ProjectRepositoriesSection
            key={`${member.environmentId}:${member.id}`}
            member={member}
            title={
              props.members.length === 1
                ? gt("Repositories")
                : gt("Repositories · {environment}", {
                    environment: environment ?? gt("Environment"),
                  })
            }
          />
        );
      })}
      <SettingsSection
        title={gt("Danger", { $context: "section heading for destructive actions" })}
      >
        <SettingsActionRow
          icon="trash"
          label={
            props.hasOtherMembers
              ? gt("Remove checkout")
              : props.members.length > 1
                ? gt("Remove this project everywhere")
                : gt("Remove project")
          }
          description={
            props.hasOtherMembers
              ? gt(
                  "Deletes the selected machine's checkout entries and their threads. Other machines and files on disk are not touched.",
                )
              : props.members.length > 1
                ? gt(
                    "{count, plural, other {Deletes all {count} checkout entries and their threads on every machine. Files on disk are not touched.}}",
                    { count: props.members.length },
                  )
                : gt("Deletes the project entry and its threads. Files on disk are not touched.")
          }
          tone="danger"
          disabled={!canRemoveGroup || isRemoving}
          loading={isRemoving}
          onPress={() => removeMembers(props.members)}
        />
      </SettingsSection>
    </>
  );
}

function RemoveCheckoutAction(props: {
  readonly member: EnvironmentProject;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const canRemove = useEnvironmentScope(props.member.environmentId, AuthOrchestrationOperateScope);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("Remove checkout {path}", { path: props.member.workspaceRoot })}
      disabled={props.disabled || !canRemove}
      onPress={props.onPress}
      className="self-start rounded-full border border-border bg-card px-3 py-1.5 disabled:opacity-40"
    >
      <Text className="font-t3-medium text-xs text-danger-foreground">
        <T>Remove checkout</T>
      </Text>
    </Pressable>
  );
}
