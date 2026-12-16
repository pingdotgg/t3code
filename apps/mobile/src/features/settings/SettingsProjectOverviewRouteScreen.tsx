import { useUiTranslation } from "../../lib/useUiTranslation";
import { ProjectRepositoriesEditor } from "./components/ProjectRepositoriesEditor";
import { ProjectConfigurationSettings } from "./ConfigurationSettings";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useGT, plural, part, useMessages } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { ProjectLabel } from "../../components/ProjectLabel";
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
  type EnvironmentProject,
  shellSnapshotSequence,
} from "@t3tools/client-runtime/state/shell";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
} from "@t3tools/client-runtime/state/projects";
import { useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { projectEnvironment } from "../../state/projects";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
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

export function SettingsProjectOverviewRouteScreen() {
  const t = useUiTranslation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const [isRemoving, setIsRemoving] = useState(false);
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
    selectedConfiguredTargets,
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
  const selectedEnvironmentIds = new Set(
    selectedConfiguredTargets.map((entry) => entry.environmentId),
  );
  const members =
    group?.members
      .map((entry) => entry.project)
      .filter((project) => selectedEnvironmentIds.has(project.environmentId)) ?? [];
  const connectedMembers = members.filter((project) =>
    selectedTargets.some((target) => target.environmentId === project.environmentId),
  );

  return (
    <>
      <SettingsScreen title={t("Projects")} menus={[environmentMenu]}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-6 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          <Button
            label={t("Import folders")}
            icon="folder.badge.plus"
            onPress={() =>
              navigation.dispatch(
                StackActions.push(
                  "AddProject",
                  selectedTargets.length === 1
                    ? { environmentId: selectedTargets[0]!.environmentId }
                    : {},
                ),
              )
            }
          />
          {connectedMembers.length === 1 ? (
            <Button
              label={t("Import sibling folders")}
              icon="folder.badge.plus"
              onPress={() =>
                navigation.dispatch(
                  StackActions.push("AddProjectFolders", {
                    environmentId: connectedMembers[0]!.environmentId,
                    parentPath:
                      getBrowseParentPath(
                        ensureBrowseDirectoryPath(connectedMembers[0]!.workspaceRoot),
                      ) ?? "~/",
                  }),
                )
              }
            />
          ) : null}
          {selectedProjectKey === null ? (
            <Text className="px-2 text-base text-foreground-muted">
              {t(
                "Choose a project with the filter above to manage its name, checkouts and removal.",
              )}
            </Text>
          ) : !group || members.length === 0 ? (
            <Text className="px-2 text-base text-foreground-muted">
              {t(
                "This project has no checkout on the selected connected environments. Change the filter above.",
              )}
            </Text>
          ) : (
            <ProjectOverviewContent
              key={`${selectedProjectKey}:${members.map((member) => member.id).join(",")}`}
              members={members}
              group={group}
              connectedTargets={availableTargets}
              environments={selectedConfiguredTargets}
              hasOtherMembers={members.length < (group?.members.length ?? 0)}
              isRemoving={isRemoving}
              setIsRemoving={setIsRemoving}
              startRemoval={startRemoval}
              finishRemoval={finishRemoval}
              projectKey={selectedProjectKey}
              onProjectRemoved={finishProjectRemoval}
            />
          )}
        </ScrollView>
      </SettingsScreen>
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
  readonly onProjectRemoved: (projectKey: string | null) => void;
}) {
  const m = useMessages();
  const t = useUiTranslation();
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
    const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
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
        snapshotSequence: (environmentId) =>
          shellSnapshotSequence(
            appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)),
          ),
      },
      t,
    );
    Dialog.confirm({
      title: t(plan.targetKind === "checkout" ? "Remove checkout" : "Remove project"),
      message: plan.confirmationMessage,
      confirmText: t(plan.targetKind === "checkout" ? "Remove checkout" : "Remove project"),
      cancelText: t("Cancel"),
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
              input: {
                projectId: member.id,
                force: true,
                ...plan.confirmedThreads(member),
              },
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
      <View className="flex-row items-center gap-4 px-2">
        <ProjectFavicon
          environmentId={representative.environmentId}
          projectId={representative.id}
          projectTitle={representative.title}
          workspaceConfig={representative.workspaceConfig}
          workspaceRoot={representative.workspaceRoot}
          faviconPath={representative.faviconPath}
          projectIcon={representative.projectIcon}
          size={48}
        />
        <View className="min-w-0 flex-1">
          <ProjectLabel
            name={displayName}
            project={representative}
            textClassName="text-xl font-t3-semibold text-foreground"
          />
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

      <SettingsSection title={t("Project")}>
        <View className="gap-3 p-4">
          <Text className="text-sm font-t3-medium text-foreground-muted">{t("Name")}</Text>
          <View className="flex-row items-center gap-3">
            <AppTextInput
              accessibilityLabel={t("Project name")}
              className="min-h-11 min-w-0 flex-1 rounded-xl border-continuous bg-card px-3 text-base text-foreground"
              value={draftName ?? displayName}
              onChangeText={setDraftName}
              onSubmitEditing={saveName}
              returnKeyType="done"
              editable={!isSaving}
            />
            {canSave ? (
              <Button
                label={t("Save")}
                accessibilityHint={t("Save project name")}
                tone="secondary"
                onPress={saveName}
              />
            ) : null}
          </View>
        </View>
      </SettingsSection>

      {props.members
        .filter(
          (project) =>
            project.workspaceConfig !== undefined || (project.trackedFolders?.length ?? 0) === 0,
        )
        .map((project) => (
          <ProjectRepositoriesEditor
            key={`${project.environmentId}:${project.id}`}
            project={project}
          />
        ))}
      {props.members.map((project) => {
        const environment = props.environments.find(
          (entry) => entry.environmentId === project.environmentId,
        );
        return environment ? (
          <ProjectConfigurationSettings
            key={`${project.environmentId}:${project.id}`}
            project={project}
            settings={environment.serverConfig.settings}
            connected={environment.connection.phase === "connected"}
          />
        ) : null;
      })}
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
      <SettingsSection title={t("Checkouts")}>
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
                {environment?.label ?? t("Environment")}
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
      {props.members
        .filter(
          (member) =>
            member.workspaceConfig === undefined && (member.trackedFolders?.length ?? 0) > 0,
        )
        .map((member) => {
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
          label={t(
            props.hasOtherMembers
              ? gt`Remove checkout`
              : props.members.length > 1
                ? "Remove this project everywhere"
                : "Remove project",
          )}
          description={
            props.hasOtherMembers
              ? t(
                  "Deletes the selected machine's checkout entries and their threads. Other machines and files on disk are not touched.",
                )
              : props.members.length > 1
                ? t(
                    "Deletes all {count} checkout entries and their threads on every machine. Files on disk are not touched.",
                    { count: props.members.length },
                  )
                : t("Deletes the project entry and its threads. Files on disk are not touched.")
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
  const t = useUiTranslation();
  const canRemove = useEnvironmentScope(props.member.environmentId, AuthOrchestrationOperateScope);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("Remove checkout {path}", { path: props.member.workspaceRoot })}
      disabled={props.disabled || !canRemove}
      onPress={props.onPress}
      className="self-start rounded-full border border-border bg-card px-3 py-1.5 disabled:opacity-40"
    >
      <Text className="font-t3-medium text-xs text-danger-foreground">{t("Remove checkout")}</Text>
    </Pressable>
  );
}
