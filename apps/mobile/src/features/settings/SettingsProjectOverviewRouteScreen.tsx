import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { T, useGT, plural, part } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListRow } from "../../components/ui/ListRow";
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
import {
  threadRuntimeIsActive,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { useNavigation } from "@react-navigation/native";
import { useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { projectEnvironment } from "../../state/projects";
import { useNavigationThreadShells, useThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { compareTimestamps } from "../../lib/time";
import { uuidv4 } from "../../lib/uuid";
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
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { DEFAULT_SETTINGS_PAGE } from "../layout/workspace/workspace-tab-navigation";
import { readUnloadedThreadCount } from "../../state/olderSettledShelf";
import { m } from "../../i18n/messages";

export function SettingsProjectOverviewRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const [isRemoving, setIsRemoving] = useState(false);
  const [search, setSearch] = useState("");
  const threads = useNavigationThreadShells();
  const { environments } = useEnvironments();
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
  const {
    availableTargets,
    selectedTargets,
    selectedIds,
    projectGroups,
    selectedProjectKey,
    selectProject,
    getSelectedProjectKey,
  } = useSettingsEnvironmentFilter();
  // The filter can move to another project while a removal is still running.
  const finishProjectRemoval = (projectKey: string | null) => {
    if (getSelectedProjectKey() !== projectKey) return;
    if (navigation.isFocused())
      leaveSettingsPage(navigation, workspaceHasColumns(), DEFAULT_SETTINGS_PAGE);
    // Otherwise the filter keeps pointing at the removed project as an unavailable one.
    selectProject(null);
  };
  const group = projectGroups.find((entry) => entry.key === selectedProjectKey);
  const members =
    group?.members
      .map((entry) => entry.project)
      .filter((project) =>
        selectedTargets.some((target) => target.environmentId === project.environmentId),
      ) ?? [];
  const searchTerm = search.trim().toLocaleLowerCase();
  const visibleGroups = projectGroups
    .filter((projectGroup) =>
      projectGroup.members.some(({ project }) => {
        if (selectedIds !== null && !selectedIds.has(project.environmentId)) return false;
        const environment = environments.find(
          (entry) => entry.environmentId === project.environmentId,
        );
        return [projectGroup.label, project.workspaceRoot, environment?.label ?? ""].some((value) =>
          value.toLocaleLowerCase().includes(searchTerm),
        );
      }),
    )
    .sort((left, right) => Number(right.pinned) - Number(left.pinned));

  return (
    <SettingsScreen title={gt`Projects`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedProjectKey === null ? (
          <>
            <AppTextInput
              accessibilityLabel={gt`Search projects`}
              placeholder={gt`Search projects`}
              value={search}
              onChangeText={setSearch}
              autoCapitalize="none"
              returnKeyType="search"
              className="min-h-11 rounded-xl border-continuous bg-card px-3 text-base text-foreground"
            />
            {visibleGroups.length === 0 ? (
              <Text className="px-2 text-base text-foreground-muted">
                <T>No projects found</T>
              </Text>
            ) : (
              <View className="gap-3">
                {visibleGroups.map((projectGroup) => {
                  const matchingMembers = projectGroup.members
                    .map(({ project }) => project)
                    .filter(
                      (project) => selectedIds === null || selectedIds.has(project.environmentId),
                    );
                  const member = matchingMembers[0]!;
                  const matchingThreads = threadsForProject(projectGroup, threads);
                  const active = matchingThreads.filter(
                    (thread) =>
                      threadRuntimeIsActive(thread.runtime) &&
                      (selectedIds === null || selectedIds.has(thread.environmentId)) &&
                      availableTargets.some(
                        (target) => target.environmentId === thread.environmentId,
                      ),
                  ).length;
                  const environmentLabels = [
                    ...new Set(
                      matchingMembers.map(
                        (project) =>
                          environments.find(
                            (entry) => entry.environmentId === project.environmentId,
                          )?.label ?? gt`Environment`,
                      ),
                    ),
                  ].join(" · ");
                  return (
                    <Pressable
                      key={projectGroup.key}
                      accessibilityRole="button"
                      accessibilityLabel={projectGroup.label}
                      onPress={() => selectProject(projectGroup.key)}
                      className="flex-row items-center gap-3 rounded-2xl bg-card p-4"
                    >
                      <ProjectFavicon
                        environmentId={member.environmentId}
                        projectTitle={member.title}
                        workspaceRoot={member.workspaceRoot}
                        faviconPath={member.faviconPath}
                        projectIcon={member.projectIcon}
                        size={40}
                      />
                      <View className="min-w-0 flex-1 gap-1">
                        <View className="flex-row items-center gap-2">
                          <Text
                            className="shrink text-base font-t3-semibold text-foreground"
                            numberOfLines={1}
                          >
                            {projectGroup.label}
                          </Text>
                          {projectGroup.pinned ? (
                            <SymbolView
                              name="pin"
                              size={12}
                              tintColorClassName="accent-foreground-muted"
                            />
                          ) : null}
                        </View>
                        <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                          {environmentLabels}
                        </Text>
                        {active > 0 ? (
                          <Text className="text-sm text-foreground-muted">
                            {gt`${plural(
                              { count: active },
                              {
                                one: part`${{ count: active }} active agent`,
                                other: part`${{ count: active }} active agents`,
                              },
                            )}`}
                          </Text>
                        ) : null}
                        {projectGroup.archived ? (
                          <Text className="text-xs text-foreground-muted">
                            <T>Archived</T>
                          </Text>
                        ) : null}
                      </View>
                      <SymbolView
                        name="chevron.right"
                        size={14}
                        tintColorClassName="accent-chevron"
                      />
                    </Pressable>
                  );
                })}
              </View>
            )}
          </>
        ) : !group || members.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>
              This project has no checkout on the selected connected environments. Change the filter
              above.
            </T>
          </Text>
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
            onProjectRemoved={finishProjectRemoval}
            onShowProjects={() => selectProject(null)}
          />
        )}
      </ScrollView>
    </SettingsScreen>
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
  readonly onProjectRemoved: (projectKey: string | null) => void;
  readonly onShowProjects: () => void;
}) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const navigationThreads = useNavigationThreadShells();
  const recentThreads = threadsForProject(props.group, navigationThreads)
    .filter((thread) =>
      props.members.some(
        (member) => member.environmentId === thread.environmentId && member.id === thread.projectId,
      ),
    )
    .slice(0, 5);
  const { isRemoving, setIsRemoving, startRemoval, finishRemoval } = props;
  const representative = props.members[0]!;
  const allMembers = props.group.members.map((member) => member.project);
  const operableEnvironments = useEnvironmentsWithScope(allMembers, AuthOrchestrationOperateScope);
  const writableMembers = props.members.filter(
    (member) =>
      props.connectedTargets.some((target) => target.environmentId === member.environmentId) &&
      operableEnvironments.has(member.environmentId),
  );
  const newChatProject = writableMembers[0];
  const displayName = deriveProjectGroupLabel({
    groupKey: props.group.key,
    representative,
    members: props.members,
  });
  const [draftName, setDraftName] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const threads = useThreadShells();
  const canRemoveGroup = props.members.every((member) =>
    operableEnvironments.has(member.environmentId),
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
        memberTargets[index] === undefined || operableEnvironments.has(member.environmentId),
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
        Dialog.alert(gt`Failed to update project`, gt`This connection can no longer change it.`);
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
            gt`Failed to update "${{ project: member.title }}"`,
            error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : gt`An error occurred.`,
          );
        }
        break;
      }
    }
    setIsOrganizing(false);
  };
  const nextName = (draftName ?? displayName).trim();
  const canEditName = writableMembers.length > 0;
  const canSave = canEditName && !isSaving && nextName.length > 0 && nextName !== displayName;

  const checkRemovalAccess = (members: readonly EnvironmentProject[]) => {
    const denied = members.find(
      (member) => !readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
    );
    if (!denied) return true;
    const environment = props.environments.find(
      (entry) => entry.environmentId === denied.environmentId,
    );
    Dialog.alert(
      gt`Failed to remove project`,
      environment
        ? gt`This connection cannot change projects in ${{ environment: environment.label }}.`
        : gt`This connection cannot change projects in this environment.`,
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
      title: plan.targetKind === "checkout" ? gt`Remove checkout` : gt`Remove project`,
      message: plan.confirmationMessage,
      confirmText: plan.targetKind === "checkout" ? gt`Remove checkout` : gt`Remove project`,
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
                  gt`Failed to remove "${{ project: member.title }}"`,
                  error instanceof Error
                    ? (errorDisplayMessage(error, m) ?? error.message)
                    : gt`An error occurred.`,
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
    const targets = writableMembers.filter((member) =>
      readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
    );
    if (targets.length === 0) return;
    setIsSaving(true);
    void (async () => {
      const results = await Promise.all(
        targets.map((member) =>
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
      <View className="flex-row items-center justify-between gap-3">
        <Button label={gt`All projects`} tone="secondary" onPress={props.onShowProjects} />
        <Button
          label={gt`New chat`}
          onPress={() => {
            if (!newChatProject) return;
            selectDetail({
              name: "Thread",
              params: {
                draft: {
                  requestId: uuidv4(),
                  environmentId: String(newChatProject.environmentId),
                  projectId: String(newChatProject.id),
                },
              },
            });
          }}
          disabled={!newChatProject}
        />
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
            {gt`${plural(
              { count: props.members.length },
              {
                one: part`${{ count: props.members.length }} checkout`,
                other: part`${{ count: props.members.length }} checkouts`,
              },
            )}`}
          </Text>
        </View>
      </View>

      {recentThreads.length > 0 ? (
        <SettingsSection title={gt`Recent chats`}>
          {recentThreads.map((thread) => (
            <ListRow
              key={`${thread.environmentId}:${thread.id}`}
              label={thread.title}
              {...(thread.branch ? { description: thread.branch } : {})}
              onPress={() =>
                selectDetail({
                  name: "Thread",
                  params: {
                    environmentId: String(thread.environmentId),
                    threadId: String(thread.id),
                  },
                })
              }
            />
          ))}
        </SettingsSection>
      ) : null}

      <SettingsSection title={gt`Project`}>
        <View className="gap-3 p-4">
          <Text className="text-sm font-t3-medium text-foreground-muted">
            <T>Name</T>
          </Text>
          <View className="flex-row items-center gap-3">
            <AppTextInput
              accessibilityLabel={gt`Project name`}
              className="min-h-11 min-w-0 flex-1 rounded-xl border-continuous bg-card px-3 text-base text-foreground"
              value={draftName ?? displayName}
              onChangeText={setDraftName}
              onSubmitEditing={saveName}
              returnKeyType="done"
              editable={canEditName && !isSaving}
            />
            {canSave ? (
              <Button
                label={gt`Save`}
                accessibilityHint={gt`Save project name`}
                tone="secondary"
                onPress={saveName}
              />
            ) : null}
          </View>
        </View>
      </SettingsSection>

      {canOrganize ? (
        <SettingsSection title={gt`Organize`}>
          <SettingsSwitchRow
            icon="pin"
            label={gt({ context: "verb, keep the project at the top" })`Pin`}
            subtitle={
              offline
                ? gt`Connect every machine with this project to change this.`
                : gt`Pinned projects come first in project pickers.`
            }
            value={props.group.pinned}
            disabled={isOrganizing || offline}
            onValueChange={(pinned) => void organize({ pinned })}
          />
          <SettingsActionRow
            icon="archivebox"
            label={props.group.archived ? gt`Unarchive project` : gt`Archive project`}
            description={
              props.group.archived
                ? gt`Hidden from project pickers. Threads and files are kept.`
                : gt`Hides the project from project pickers. Threads and files are kept.`
            }
            disabled={isOrganizing || offline}
            onPress={() => void organize({ archived: !props.group.archived })}
          />
        </SettingsSection>
      ) : null}

      <SettingsSection title={gt`Checkouts`}>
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
                {environment?.label ?? gt`Environment`}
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
                ? gt`Repositories`
                : gt`Repositories · ${{ environment: environment ?? gt`Environment` }}`
            }
          />
        );
      })}
      <SettingsSection title={gt({ context: "section heading for destructive actions" })`Danger`}>
        <SettingsActionRow
          icon="trash"
          label={
            props.hasOtherMembers
              ? gt`Remove checkout`
              : props.members.length > 1
                ? gt`Remove this project everywhere`
                : gt`Remove project`
          }
          description={
            props.hasOtherMembers
              ? gt`Deletes the selected machine's checkout entries and their threads. Other machines and files on disk are not touched.`
              : props.members.length > 1
                ? gt`${plural(
                    { count: props.members.length },
                    {
                      other: part`Deletes all ${{ count: props.members.length }} checkout entries and their threads on every machine. Files on disk are not touched.`,
                    },
                  )}`
                : gt`Deletes the project entry and its threads. Files on disk are not touched.`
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
      accessibilityLabel={gt`Remove checkout ${{ path: props.member.workspaceRoot }}`}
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

function threadsForProject(group: ProjectGroup, threads: readonly EnvironmentThreadShell[]) {
  return threads
    .filter(
      (thread) =>
        !thread.deletedAt &&
        !thread.archivedAt &&
        group.members.some(
          ({ project }) =>
            project.environmentId === thread.environmentId && project.id === thread.projectId,
        ),
    )
    .sort((left, right) => compareTimestamps(right.updatedAt, left.updatedAt));
}
