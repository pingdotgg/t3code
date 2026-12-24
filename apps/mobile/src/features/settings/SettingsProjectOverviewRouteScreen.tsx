import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useMessages, T, useGT, plural, part } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import * as Dialog from "../../components/ui/Dialog";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { fileBasename } from "@t3tools/shared/path";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  pickableProjectGroups,
  checkoutGroupingChoices,
  deriveProjectGroupLabel,
  derivePhysicalProjectKey,
  type ProjectGroup,
  projectGroupKeyAfterChange,
  type ProjectGroupingSelection,
  withProjectGroupingOverride,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  type EnvironmentProject,
  shellSnapshotSequence,
} from "@t3tools/client-runtime/state/shell";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useProjects } from "../../state/entities";
import { saveMobilePreferences } from "../../state/preferences";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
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
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { projectIconText } from "@t3tools/client-runtime/project-icon-settings";
import { ListRow } from "../../components/ui/ListRow";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useProjectModel } from "./SettingsProjectModelRouteScreen";
import { useProjectMembersUpdate, useSelectedProject } from "./useSelectedProject";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { ProjectActionsSection } from "./ProjectActionsSection";
import { ProjectRepositoriesSection } from "./ProjectRepositoriesSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { leaveSettingsPage } from "./settings-navigation";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { DEFAULT_SETTINGS_PAGE } from "../layout/workspace/workspace-tab-navigation";
import { readUnloadedThreadCount } from "../../state/olderSettledShelf";

/** Settings → Projects: every project, or the one the filter picks. */
export function SettingsProjectOverviewRouteScreen() {
  const navigation = useNavigation();
  const { selectedProjectKey, selectProject } = useSettingsEnvironmentFilter();
  // A project opened from the list is picked in the filter for as long as its page is open.
  const [opened, setOpened] = useState(false);
  const closeOpened = useEffectEvent(() => {
    if (!opened) return;
    setOpened(false);
    selectProject(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native back gesture closes a project's page without a call here
  useEffect(() => navigation.addListener("focus", () => closeOpened()), [navigation]);
  if (selectedProjectKey !== null && !opened) return <SettingsProjectRouteScreen />;
  return (
    <ProjectList
      onOpen={(projectKey) => {
        setOpened(true);
        selectProject(projectKey);
        navigation.navigate("SettingsProject");
      }}
    />
  );
}

function ProjectList({ onOpen }: { readonly onOpen: (projectKey: string) => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectableProjectGroups } = useSettingsEnvironmentFilter();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const row = (group: ProjectGroup) => {
    const members = group.members.map((member) => member.project);
    const [representative] = members;
    if (representative === undefined) return null;
    return (
      <ListRow
        key={group.key}
        leading={
          <ProjectFavicon
            environmentId={representative.environmentId}
            projectTitle={representative.title}
            workspaceRoot={representative.workspaceRoot}
            faviconPath={representative.faviconPath}
            projectIcon={representative.projectIcon}
            size={24}
          />
        }
        label={group.label}
        description={[
          ...new Set(
            members.map(
              ({ environmentId }) =>
                savedConnectionsById[environmentId]?.environmentLabel ?? gt`Environment`,
            ),
          ),
        ].join(", ")}
        oneLine
        onPress={() => onOpen(group.key)}
      />
    );
  };
  const archived = selectableProjectGroups.filter((group) => group.archived);
  const current = pickableProjectGroups(selectableProjectGroups);
  return (
    <SettingsScreen title={gt`Projects`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <ListRow
            icon="plus"
            label={gt`Add project`}
            onPress={() => navigation.navigate("AddProject")}
          />
        </SettingsSection>
        {selectableProjectGroups.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Connect an environment with projects to manage them.</T>
          </Text>
        ) : null}
        {current.length === 0 ? null : <SettingsSection>{current.map(row)}</SettingsSection>}
        {archived.length === 0 ? null : (
          <SettingsSection
            title={gt({ context: "section heading for archived projects" })`Archived`}
          >
            {archived.map(row)}
          </SettingsSection>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

/** One project: its name, icon, model, checkouts and removal. */
export function SettingsProjectRouteScreen() {
  const gt = useGT();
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
  const selectedEnvironmentIds = new Set(selectedTargets.map((entry) => entry.environmentId));
  const members =
    group?.members
      .map((entry) => entry.project)
      .filter((project) => selectedEnvironmentIds.has(project.environmentId)) ?? [];

  return (
    <SettingsScreen title={gt`Project`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedProjectKey === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Pick a project with the filter above.</T>
          </Text>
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
            onMoved={selectProject}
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
  /** A new grouping rule left this project without checkouts and moved its last one to `groupKey`. */
  readonly onMoved: (groupKey: string) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { isRemoving, setIsRemoving, startRemoval, finishRemoval } = props;
  const representative = props.members[0]!;
  const displayName = deriveProjectGroupLabel({
    groupKey: props.group.key,
    representative,
    members: props.members,
  });
  const navigation = useNavigation();
  const project = useSelectedProject();
  const model = useProjectModel(project);
  const allMembers = props.group.members.map((member) => member.project);
  const removableEnvironments = useEnvironmentsWithScope(allMembers, AuthOrchestrationOperateScope);
  const canRemoveGroup = props.members.every((member) =>
    removableEnvironments.has(member.environmentId),
  );
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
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
  const updateMembers = useProjectMembersUpdate();
  const organize = async (input: { readonly pinned?: boolean; readonly archived?: boolean }) => {
    setIsOrganizing(true);
    await updateMembers(allMembers, input);
    setIsOrganizing(false);
  };
  const rename = (typed: string) =>
    void Dialog.prompt({
      title: gt`Rename project`,
      placeholder: gt`Project name`,
      initialValue: typed,
      confirmText: gt`Save`,
      onConfirm: (value) => {
        const title = value.trim();
        if (title === "" || title === displayName) return;
        void updateMembers(props.members, { title }).then((saved) => {
          if (!saved) rename(value);
        });
      },
    });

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

  return (
    <>
      <SettingsSection
        title={gt`Project`}
        footer={
          !canRemoveGroup
            ? gt`This connection cannot change every checkout of this project.`
            : (model.lock ?? undefined)
        }
      >
        <ListRow
          icon="pencil"
          label={gt`Name`}
          detail={displayName}
          disabled={!canRemoveGroup}
          onPress={() => rename(displayName)}
        />
        <ListRow
          leading={
            <ProjectFavicon
              environmentId={representative.environmentId}
              projectTitle={representative.title}
              workspaceRoot={representative.workspaceRoot}
              faviconPath={representative.faviconPath}
              projectIcon={representative.projectIcon}
              size={24}
            />
          }
          label={gt`Icon`}
          detail={projectIconText(representative, m)}
          disabled={!canRemoveGroup}
          onPress={() => navigation.navigate("SettingsProjectIcon")}
        />
        <ListRow
          icon="slider.horizontal.3"
          label={gt`Model`}
          detail={model.label}
          disabled={model.options.length === 0 || model.lock !== null}
          onPress={() => navigation.navigate("SettingsProjectModel")}
        />
        {model.overridden && model.lock === null ? (
          <SettingsActionRow
            icon="arrow.uturn.backward"
            label={gt`Use the default model`}
            onPress={model.reset}
          />
        ) : null}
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

      {project === null ? null : <ProjectActionsSection project={project} />}

      <SettingsSection
        title={gt`Checkouts`}
        footer={gt`The grouping rule decides which project a checkout is part of on this device.`}
      >
        {props.members.map((member) => (
          <CheckoutRow
            key={`${member.environmentId}:${member.id}`}
            member={member}
            environmentLabel={
              props.environments.find((entry) => entry.environmentId === member.environmentId)
                ?.label ?? gt`Environment`
            }
            groupKey={props.group.key}
            visibleEnvironmentIds={new Set(props.environments.map((entry) => entry.environmentId))}
            onMoved={props.onMoved}
            {...(props.members.length > 1 || props.hasOtherMembers
              ? { onRemove: () => removeMembers([member]) }
              : {})}
            isRemoving={isRemoving}
          />
        ))}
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

/** One checkout. Its menu sets the grouping rule, copies the folder's path and removes it. */
function CheckoutRow(props: {
  readonly member: EnvironmentProject;
  readonly environmentLabel: string;
  readonly groupKey: string;
  /** The environments the Settings filter shows. */
  readonly visibleEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onMoved: (groupKey: string) => void;
  readonly onRemove?: () => void;
  readonly isRemoving: boolean;
}) {
  const { member } = props;
  const gt = useGT();
  const m = useMessages();
  const canRemove = useEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope);
  const settings = useMobileProjectGroupingSettings();
  const projects = useProjects();
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const { selected, ownLabel, choices } = checkoutGroupingChoices(member, settings, m);
  const pickRule = async (rule: ProjectGroupingSelection) => {
    if (rule === selected) return;
    const key = derivePhysicalProjectKey(member);
    const next = {
      ...settings,
      sidebarProjectGroupingOverrides: withProjectGroupingOverride(
        settings.sidebarProjectGroupingOverrides,
        key,
        rule,
      ),
    };
    const movedTo = projectGroupKeyAfterChange(
      props.groupKey,
      member,
      projects.filter((project) => props.visibleEnvironmentIds.has(project.environmentId)),
      next,
    );
    if (movedTo !== props.groupKey) props.onMoved(movedTo);
    const result = await savePreferences({
      transform: (current) => ({
        projectGroupingOverrides: withProjectGroupingOverride(
          current.projectGroupingOverrides,
          key,
          rule,
        ),
      }),
    });
    if (result._tag === "Failure" && movedTo !== props.groupKey) props.onMoved(props.groupKey);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not save grouping rule`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      );
    }
  };
  return (
    <Menu
      actions={[
        {
          id: "rules",
          title: gt`Grouping rule`,
          subtitle: choices.find(({ id }) => id === selected)?.label,
          subactions: choices.map(({ id, label }) => ({
            id: `rule:${id}`,
            title: label,
            state: id === selected ? ("on" as const) : undefined,
          })),
        },
        {
          id: "copy-path",
          title: gt`Copy path`,
          subtitle: member.workspaceRoot,
          image: "doc.on.doc",
        },
        ...(props.onRemove
          ? [
              {
                id: "remove",
                title: gt`Remove checkout`,
                image: "trash",
                attributes: { destructive: true, disabled: props.isRemoving || !canRemove },
              },
            ]
          : []),
      ]}
      onPressAction={({ nativeEvent }) => {
        const { event } = nativeEvent;
        if (event === "copy-path") {
          copyTextWithHaptic(member.workspaceRoot, { target: "checkout path" });
        } else if (event === "remove") {
          props.onRemove?.();
        } else {
          const choice = choices.find(({ id }) => event === `rule:${id}`);
          if (choice) void pickRule(choice.id);
        }
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[props.environmentLabel, member.workspaceRoot, ownLabel]
          .filter(Boolean)
          .join(", ")}
        className="active:opacity-70"
      >
        <ListRowLayout
          label={props.environmentLabel}
          description={fileBasename(member.workspaceRoot) || member.workspaceRoot}
          detail={ownLabel ?? undefined}
          oneLine
          accessory={
            <SymbolView
              name="chevron.down"
              size={14}
              tintColorClassName="accent-chevron"
              type="monochrome"
            />
          }
        />
      </Pressable>
    </Menu>
  );
}
