import { useAtomValue } from "@effect/atom-react";
import { projectIconText } from "@t3tools/client-runtime/project-icon-settings";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  checkoutGroupingChoices,
  derivePhysicalProjectKey,
  deriveProjectGroupLabel,
  pickableProjectGroups,
  type ProjectGroup,
  projectGroupKeyAfterChange,
  type ProjectGroupingSelection,
  withProjectGroupingOverride,
} from "@t3tools/client-runtime/state/project-grouping";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
  shellSnapshotSequence,
} from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { fileBasename } from "@t3tools/shared/path";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { AddProjectRoutes, SettingsRoutes } from "../../routes.ts";
import { environmentPresentations, environmentShell } from "../../state/environments.ts";
import { projectEnvironment, projectGroupsAtom } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, sessionHasScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadShells,
  readUnloadedThreadCount,
} from "../../state/threads.ts";
import {
  preferencesAtom,
  projectGroupingAtom,
  readPreferences,
  readWrittenPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { selectedSettingsProjectKeyAtom, selectSettingsProject } from "./EnvironmentPicker.tsx";
import { copyText } from "../../platform/native.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, prompt, showAlert } from "../../ui/uikit.ts";
import { ConfirmRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { updateProjectMembers, useProjectSettings } from "./ProjectIconScreens.tsx";
import { useProjectModel } from "./projectModel.ts";
import { ProjectActionsSection } from "./ProjectActionScreens.tsx";
import { ProjectRepositoriesSection } from "./ProjectRepositoriesSection.tsx";

type Navigation = StackNavigationProp<SettingsRoutes & AddProjectRoutes>;

type Presentations = Atom.Type<typeof environmentPresentations.presentationsAtom>;

const isConnected = (presentations: Presentations, project: EnvironmentProject) =>
  presentations.get(project.environmentId)?.connection.phase === "connected";

/** Connected machines where this session may remove projects. */
const removableEnvironmentIdsAtom = Atom.make(
  (get) =>
    new Set(
      [...get(environmentPresentations.presentationsAtom)].flatMap(([id, { connection }]) =>
        connection.phase === "connected" &&
        sessionHasScope(get(environmentSession.sessionStateAtom(id)), AuthOrchestrationOperateScope)
          ? [id]
          : [],
      ),
    ),
).pipe(Atom.withLabel("nitro:removable-project-environments"));

function planRemoval(
  group: ProjectGroup<EnvironmentProject>,
  targets: ReadonlyArray<EnvironmentProject>,
  presentations: Presentations,
  threads: ReadonlyArray<EnvironmentThreadShell>,
  m: MessageResolver,
) {
  const members = group.members.map((member) => member.project);
  return planProjectRemoval(
    {
      members: targets.map((member) => ({
        ...member,
        environmentLabel: presentations.get(member.environmentId)?.entry.target.label ?? null,
      })),
      groupMemberCount: members.length,
      hasOtherMembers: false,
      displayName: deriveProjectGroupLabel({
        groupKey: group.key,
        representative: members[0]!,
        members,
      }),
      threads,
      unloadedThreadCount: readUnloadedThreadCount(targets, threads),
      snapshotSequence: (environmentId) =>
        shellSnapshotSequence(appAtomRegistry.get(environmentShell.stateValueAtom(environmentId))),
    },
    m,
  );
}

const deleteMember = (
  member: EnvironmentProject,
  removal: ReturnType<typeof planRemoval>,
): Promise<AtomCommandResult<unknown, unknown>> =>
  runAtomCommand(appAtomRegistry, projectEnvironment.delete, {
    environmentId: member.environmentId,
    input: { projectId: member.id, force: true, ...removal.confirmedThreads(member) },
  });

let removing = false;

async function confirmRemoveProject(group: ProjectGroup<EnvironmentProject>): Promise<boolean> {
  if (removing) return false;
  const members = group.members.map((member) => member.project);
  const removal = planRemoval(
    group,
    members,
    appAtomRegistry.get(environmentPresentations.presentationsAtom),
    appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
    mNow,
  );
  removing = true;
  try {
    const confirmed = await confirmAlert({
      title: mNow(msg("Remove project")),
      message: removal.confirmationMessage,
      confirmTitle: mNow(msg("Remove project")),
      destructive: true,
    });
    if (!confirmed) return false;
    // A machine can drop while the alert is open; stopping here keeps the project whole.
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const offline = members.find((member) => !isConnected(presentations, member));
    if (offline !== undefined) {
      const host = presentations.get(offline.environmentId)?.entry.target.label;
      void showAlert(
        mNow(msg`Failed to remove "${{ project: offline.title }}"`),
        host === undefined
          ? mNow(msg("This environment is not connected."))
          : mNow(msg`${{ host }} is not connected.`),
      );
      return false;
    }
    for (const member of members) {
      const failure = failureText(await deleteMember(member, removal));
      if (failure !== null) {
        void showAlert(mNow(msg`Failed to remove "${{ project: member.title }}"`), failure);
        return false;
      }
    }
    return true;
  } finally {
    removing = false;
  }
}

export function ProjectsScreen() {
  const navigation = useNavigation<Navigation>();
  const m = useMessages();
  const theme = useTheme();
  const groups = useAtomValue(projectGroupsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const removableEnvironmentIds = useAtomValue(removableEnvironmentIdsAtom);
  const open = pickableProjectGroups(groups);
  const archived = groups.filter((group) => group.archived);
  const row = (group: ProjectGroup<EnvironmentProject>) => {
    const members = group.members.map((member) => member.project);
    const [representative] = members;
    const environments = new Set(
      members.map(
        ({ environmentId }) =>
          presentations.get(environmentId)?.entry.target.label ?? m(msg("Environment")),
      ),
    );
    const content = (
      <GroupedRow
        key={group.key}
        {...(representative === undefined
          ? {}
          : {
              leading: (
                <ProjectFavicon
                  environmentId={representative.environmentId}
                  projectTitle={representative.title}
                  workspaceRoot={representative.workspaceRoot}
                  faviconPath={representative.faviconPath ?? null}
                  projectIcon={representative.projectIcon ?? null}
                  size={24}
                />
              ),
            })}
        title={group.label}
        subtitle={[...environments].join(", ")}
        subtitleLines={1}
        chevron
        onPress={() => navigation.push("Project", { groupKey: group.key })}
      />
    );
    if (!group.members.every(({ project }) => removableEnvironmentIds.has(project.environmentId))) {
      return content;
    }
    const action = { id: "remove", systemImage: "trash" };
    return (
      <SwipeActions
        key={group.key}
        resetKey={group.key}
        background={theme.groupedCard}
        actions={[
          {
            ...action,
            title: m(msg("Remove")),
            accessibilityLabel: m(msg`Remove ${{ name: group.label }}`),
            tone: "danger",
          },
        ]}
        onAction={() => confirmRemoveProject(group)}
      >
        <ContextMenu
          items={[{ ...action, title: m(msg("Remove project")), destructive: true }]}
          onSelect={() => void confirmRemoveProject(group)}
        >
          {content}
        </ContextMenu>
      </SwipeActions>
    );
  };
  return (
    <SettingsPage lazy>
      <GroupedSection key="add">
        <GroupedRow
          icon="plus"
          title={m(msg("Add project"))}
          chevron
          onPress={() => navigation.push("AddProject", undefined)}
        />
      </GroupedSection>
      {groups.length === 0 ? (
        <Note>{m(msg("Connect an environment with projects to manage them."))}</Note>
      ) : null}
      {open.length > 0 ? <GroupedSection>{open.map(row)}</GroupedSection> : null}
      {archived.length > 0 ? (
        <GroupedSection
          title={m(msg({ context: "section heading for archived projects" })`Archived`)}
        >
          {archived.map(row)}
        </GroupedSection>
      ) : null}
    </SettingsPage>
  );
}

function failureText(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success") return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error
    ? (errorDisplayMessage(failure, mNow) ?? failure.message)
    : mNow(msg("An error occurred."));
}

export function ProjectScreen() {
  const { groupKey } = useRoute().params as SettingsRoutes["Project"];
  const m = useMessages();
  const group = useAtomValue(projectGroupsAtom).find((entry) => entry.key === groupKey);
  if (group === undefined) {
    return (
      <SettingsPage lazy>
        <Note>{m(msg("This project is no longer on a connected environment."))}</Note>
      </SettingsPage>
    );
  }
  return <ProjectOverview key={group.key} group={group} />;
}

function ProjectOverview(props: { readonly group: ProjectGroup<EnvironmentProject> }) {
  const navigation = useNavigation<Navigation>();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const operableEnvironmentIds = useAtomValue(removableEnvironmentIdsAtom);
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const members = props.group.members.map((member) => member.project);
  const displayName = deriveProjectGroupLabel({
    groupKey: props.group.key,
    representative: members[0]!,
    members,
  });
  const representative = members[0]!;
  const canEdit = useProjectSettings(props.group.key)?.canEdit === true;
  const model = useProjectModel(members);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labelOf = (project: Pick<EnvironmentProject, "environmentId">) =>
    presentations.get(project.environmentId)?.entry.target.label ?? null;
  const connected = (project: EnvironmentProject) => isConnected(presentations, project);
  const canOrganize = members.every(
    (member) =>
      connected(member) &&
      presentations.get(member.environmentId)?.serverConfig?.environment.capabilities
        .projectOrganization === true,
  );

  const runAll = async (
    targets: ReadonlyArray<EnvironmentProject>,
    action: (member: EnvironmentProject) => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (pending) return false;
    setPending(true);
    setError(null);
    for (const member of targets) {
      const failure = failureText(await action(member));
      if (failure !== null) {
        setPending(false);
        setError(`${member.title}: ${failure}`);
        return false;
      }
    }
    setPending(false);
    return true;
  };
  const update = (input: { readonly pinned?: boolean; readonly archived?: boolean }) =>
    runAll(members, (member) =>
      runAtomCommand(appAtomRegistry, projectEnvironment.update, {
        environmentId: member.environmentId,
        input: { projectId: member.id, ...input },
      }),
    );
  const plan = (targets: ReadonlyArray<EnvironmentProject>) =>
    planRemoval(props.group, targets, presentations, threads, m);
  // The plan each row was armed with: later renders may hold threads its prompt never counted.
  const armedRemovals = useRef(new Map<string, ReturnType<typeof plan>>());
  const removalRow = (key: string, targets: ReadonlyArray<EnvironmentProject>) => {
    const removal = plan(targets);
    return {
      confirmTitle: removal.confirmationMessage,
      onArm: () => armedRemovals.current.set(key, removal),
      onConfirm: () => {
        const armed = armedRemovals.current.get(key) ?? removal;
        void runAll(targets, (member) => deleteMember(member, armed)).then((removed) => {
          if (removed && targets.length === members.length) navigation.goBack();
        });
      },
    };
  };
  const removeCheckout = async (member: EnvironmentProject) => {
    const removal = plan([member]);
    const confirmed = await confirmAlert({
      title: m(msg("Remove checkout")),
      message: removal.confirmationMessage,
      confirmTitle: m(msg("Remove checkout")),
      destructive: true,
    });
    if (confirmed) await runAll([member], (target) => deleteMember(target, removal));
  };
  const rename = async (typed: string) => {
    const value = await prompt({
      title: m(msg("Rename project")),
      placeholder: m(msg("Project name")),
      initialValue: typed,
      confirmText: m(msg("Save")),
    });
    const title = value?.trim() ?? "";
    if (value === undefined || title === "" || title === displayName) return;
    if (!(await updateProjectMembers(members, { title }))) await rename(value);
  };

  return (
    <SettingsPage lazy>
      <GroupedSection
        title={m(msg("Project"))}
        {...(!canEdit
          ? { footer: m(msg("This connection cannot change every checkout of this project.")) }
          : model.lock === null
            ? {}
            : { footer: model.lock })}
      >
        <GroupedRow
          icon="pencil"
          title={m(msg("Name"))}
          detail={displayName}
          chevron
          disabled={!canEdit}
          onPress={() => void rename(displayName)}
        />
        <GroupedRow
          leading={
            <ProjectFavicon
              environmentId={representative.environmentId}
              projectTitle={representative.title}
              workspaceRoot={representative.workspaceRoot}
              faviconPath={representative.faviconPath ?? null}
              projectIcon={representative.projectIcon ?? null}
              size={24}
            />
          }
          title={m(msg("Icon"))}
          detail={projectIconText(representative, m)}
          chevron
          disabled={!canEdit}
          onPress={() => navigation.push("ProjectIcon", { groupKey: props.group.key })}
        />
        <GroupedRow
          icon="slider.horizontal.3"
          title={m(msg("Model"))}
          detail={model.label}
          chevron
          disabled={!model.available || model.lock !== null}
          onPress={model.pick}
        />
        {model.overridden && model.lock === null ? (
          <GroupedRow
            icon="arrow.uturn.backward"
            title={m(msg("Use the default model"))}
            onPress={model.reset}
          />
        ) : null}
      </GroupedSection>
      <GroupedSection
        title={m(msg("Organize"))}
        {...(canOrganize
          ? {}
          : { footer: m(msg("Connect every machine with this project to change this.")) })}
      >
        <ToggleRow
          title={m(msg({ context: "verb, keep the project at the top" })`Pin`)}
          description={m(msg("First in project pickers."))}
          value={props.group.pinned}
          disabled={!canOrganize || pending}
          onChange={(pinned) => void update({ pinned })}
        />
        <ToggleRow
          title={m(msg("Archive project"))}
          description={m(msg("Hidden from pickers. Nothing is deleted."))}
          value={props.group.archived}
          disabled={!canOrganize || pending}
          onChange={(archived) => void update({ archived })}
        />
      </GroupedSection>
      <ProjectActionsSection
        groupKey={props.group.key}
        displayName={displayName}
        members={members}
        labelOf={labelOf}
      />
      <GroupedSection
        title={m(msg("Checkouts"))}
        footer={m(
          msg("The grouping rule decides which project a checkout is part of on this device."),
        )}
      >
        {members.map((member) => (
          <CheckoutRow
            key={`${member.environmentId}:${member.id}`}
            member={member}
            environmentLabel={labelOf(member) ?? m(msg("Environment"))}
            groupKey={props.group.key}
            onMoved={(groupKey) => navigation.setParams({ groupKey })}
            {...(members.length > 1
              ? {
                  onRemove: () => void removeCheckout(member),
                  removable: !pending && operableEnvironmentIds.has(member.environmentId),
                }
              : {})}
          />
        ))}
      </GroupedSection>
      {members.map((member) => (
        <ProjectRepositoriesSection
          key={`${member.environmentId}:${member.id}`}
          member={member}
          title={
            members.length === 1
              ? m(msg("Repositories"))
              : m(msg`Repositories · ${{ environment: labelOf(member) ?? m(msg("Environment")) }}`)
          }
        />
      ))}
      <GroupedSection>
        <ConfirmRow
          icon="trash"
          title={m(msg("Remove project"))}
          destructive
          disabled={pending || !members.every(connected)}
          {...removalRow("project", members)}
        />
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </SettingsPage>
  );
}

/** One checkout. Its menu sets the grouping rule, copies the folder's path and removes it. */
function CheckoutRow(props: {
  readonly member: EnvironmentProject;
  readonly environmentLabel: string;
  readonly groupKey: string;
  readonly onMoved: (groupKey: string) => void;
  readonly onRemove?: () => void;
  readonly removable?: boolean;
}) {
  const { member } = props;
  const theme = useTheme();
  const m = useMessages();
  const settings = useAtomValue(projectGroupingAtom);
  const { selected, ownLabel, choices } = checkoutGroupingChoices(member, settings, m);
  const pickRule = (rule: ProjectGroupingSelection) => {
    if (rule === selected) return;
    const overrides = withProjectGroupingOverride(
      settings.sidebarProjectGroupingOverrides,
      derivePhysicalProjectKey(member),
      rule,
    );
    const groupAfter = (sidebarProjectGroupingOverrides: typeof overrides) =>
      projectGroupKeyAfterChange(
        props.groupKey,
        member,
        appAtomRegistry.get(environmentProjects.projectsAtom),
        { ...settings, sidebarProjectGroupingOverrides },
      );
    const movedTo = groupAfter(overrides);
    const follow = (from: string, to: string) => {
      if (from === to) return;
      props.onMoved(to);
      // The Settings filter would otherwise keep pointing at a project that is gone.
      if (appAtomRegistry.get(selectedSettingsProjectKeyAtom) === from) selectSettingsProject(to);
    };
    follow(props.groupKey, movedTo);
    savePreferences({ projectGroupingOverrides: overrides }).catch(() => {
      // The write failed, so the rule would be gone after a restart; go back to what is saved.
      if (readPreferences().projectGroupingOverrides !== overrides) return;
      const written = readWrittenPreferences().projectGroupingOverrides;
      appAtomRegistry.set(preferencesAtom, {
        ...readPreferences(),
        projectGroupingOverrides: written,
      });
      follow(movedTo, groupAfter(written));
      void showAlert(mNow(msg("Could not save grouping rule")), mNow(msg("An error occurred.")));
    });
  };
  return (
    <View>
      <GroupedRow
        title={props.environmentLabel}
        subtitle={fileBasename(member.workspaceRoot) || member.workspaceRoot}
        subtitleLines={1}
        {...(ownLabel === null ? {} : { detail: ownLabel })}
        accessory={<Icon name="chevron.down" size={14} color={theme.chevron} />}
      />
      <MenuOverlay
        accessibilityTitle={[props.environmentLabel, member.workspaceRoot, ownLabel]
          .filter(Boolean)
          .join(", ")}
        items={[
          ...choices.map(({ id, label }) => ({
            id: `rule:${id}`,
            title: label,
            group: "rule",
            on: id === selected,
          })),
          {
            id: "copy-path",
            title: m(msg("Copy path")),
            subtitle: member.workspaceRoot,
            systemImage: "doc.on.doc",
            group: "manage",
            on: false,
          },
          ...(props.onRemove === undefined
            ? []
            : [
                {
                  id: "remove",
                  title: m(msg("Remove checkout")),
                  systemImage: "trash",
                  group: "manage",
                  on: false,
                  destructive: true,
                  disabled: props.removable !== true,
                },
              ]),
        ]}
        onSelect={(id) => {
          if (id === "copy-path") copyText(member.workspaceRoot);
          else if (id === "remove") props.onRemove?.();
          else {
            const choice = choices.find((candidate) => id === `rule:${candidate.id}`);
            if (choice !== undefined) pickRule(choice.id);
          }
        }}
      />
    </View>
  );
}
