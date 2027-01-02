import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  deriveProjectGroupLabel,
  pickableProjectGroups,
  type ProjectGroup,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  isRemovingAny,
  planProjectRemoval,
  removingProjectsAtom,
  runProjectRemoval,
} from "@t3tools/client-runtime/state/projects";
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
import * as Atom from "effect/reactivity/Atom";
import { msg, plural, part } from "gt-i18n";
import { useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { AddProjectRoutes, SettingsRoutes } from "../../routes.ts";
import { environmentPresentations, environmentShell } from "../../state/environments.ts";
import { moveUnsentNewChats } from "../../state/newChat.ts";
import { projectEnvironment, projectGroupsAtom } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, sessionHasScope } from "../../state/server.ts";
import { environmentThreadShells, readUnloadedThreadCount } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import {
  ActionRow,
  ConfirmRow,
  FieldRow,
  Note,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";
import { ProjectRepositoriesSection } from "./ProjectRepositoriesSection.tsx";

type Navigation = StackNavigationProp<SettingsRoutes & AddProjectRoutes>;

const checkoutCount = (count: number, m: MessageResolver) =>
  m(
    msg`${plural({ count }, { one: part`${{ count }} checkout`, other: part`${{ count }} checkouts` })}`,
  );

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
      checkouts: members,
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

/** Runs `deleteAll`, then moves the unsent chats of the checkouts it removed, even if it stopped early. */
async function removeMembers(
  removal: ReturnType<typeof planRemoval>,
  deleteAll: (
    deleteMember: (member: EnvironmentProject) => Promise<AtomCommandResult<unknown, unknown>>,
  ) => Promise<boolean>,
): Promise<boolean> {
  const removed: EnvironmentProject[] = [];
  const allRemoved = await deleteAll(async (member) => {
    const result = await runAtomCommand(appAtomRegistry, projectEnvironment.delete, {
      environmentId: member.environmentId,
      input: { projectId: member.id, force: true, ...removal.confirmedThreads(member) },
    });
    if (result._tag === "Success") removed.push(member);
    return result;
  });
  for (const { from, to } of removal.draftMoves(removed)) {
    if (to === undefined) continue;
    await moveUnsentNewChats(
      { environmentId: from.environmentId, projectId: from.id },
      { environmentId: to.environmentId, projectId: to.id },
    );
  }
  return allRemoved;
}

let confirming = false;

async function confirmRemoveProject(group: ProjectGroup<EnvironmentProject>): Promise<boolean> {
  const members = group.members.map((member) => member.project);
  if (confirming || isRemovingAny(appAtomRegistry.get(removingProjectsAtom), members)) return false;
  const removal = planRemoval(
    group,
    members,
    appAtomRegistry.get(environmentPresentations.presentationsAtom),
    appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
    mNow,
  );
  confirming = true;
  const confirmed = await confirmAlert({
    title: mNow(msg("Remove project")),
    message: removal.confirmationMessage,
    confirmTitle: mNow(msg("Remove project")),
    destructive: true,
  }).finally(() => {
    confirming = false;
  });
  if (!confirmed) return false;
  const removed = await runProjectRemoval(appAtomRegistry, members, async () => {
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
    return await removeMembers(removal, async (deleteMember) => {
      for (const member of members) {
        const failure = failureText(await deleteMember(member));
        if (failure !== null) {
          void showAlert(mNow(msg`Failed to remove "${{ project: member.title }}"`), failure);
          return false;
        }
      }
      return true;
    });
  });
  return removed ?? false;
}

export function ProjectsScreen() {
  const navigation = useNavigation<Navigation>();
  const m = useMessages();
  const theme = useTheme();
  const groups = useAtomValue(projectGroupsAtom);
  const removableEnvironmentIds = useAtomValue(removableEnvironmentIdsAtom);
  const removing = useAtomValue(removingProjectsAtom);
  const open = pickableProjectGroups(groups);
  const archived = groups.filter((group) => group.archived);
  const row = (group: ProjectGroup<EnvironmentProject>) => {
    const content = (
      <GroupedRow
        key={group.key}
        icon={group.pinned ? "pin" : "folder"}
        title={group.label}
        subtitle={checkoutCount(group.members.length, m)}
        {...(group.offline ? { detail: m(msg({ context: "connection status" })`Offline`) } : {})}
        chevron
        accessory={
          isRemovingAny(
            removing,
            group.members.map((member) => member.project),
          ) ? (
            <ActivityIndicator />
          ) : undefined
        }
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
          subtitle={m(msg("Clone a repository, open a folder, or start a new one"))}
          chevron
          onPress={() => navigation.push("AddProject", undefined)}
        />
      </GroupedSection>
      {groups.length === 0 ? (
        <Note>{m(msg("Connect an environment with projects to manage them."))}</Note>
      ) : null}
      {open.length > 0 ? (
        <GroupedSection footer={m(msg("Grouped as Settings → General says."))}>
          {open.map(row)}
        </GroupedSection>
      ) : null}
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
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const members = props.group.members.map((member) => member.project);
  const removing = useAtomValue(removingProjectsAtom);
  const isRemoving = isRemovingAny(removing, members);
  const displayName = deriveProjectGroupLabel({
    groupKey: props.group.key,
    representative: members[0]!,
    members,
  });
  const [name, setName] = useState(displayName);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labelOf = (project: EnvironmentProject) =>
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
  const update = (input: {
    readonly title?: string;
    readonly pinned?: boolean;
    readonly archived?: boolean;
  }) =>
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
        void runProjectRemoval(appAtomRegistry, targets, () =>
          removeMembers(armed, (deleteMember) => runAll(targets, deleteMember)),
        ).then((removed) => {
          if (!removed || targets.length !== members.length) return;
          // goBack() closes whichever page is on top, and the user may have left this one.
          const top = navigation.getState().routes.at(-1);
          if (top?.name !== "Project") return;
          const { groupKey } = top.params as SettingsRoutes["Project"];
          if (groupKey === props.group.key) navigation.goBack();
        });
      },
    };
  };
  const trimmed = name.trim();
  const offline = members.find((member) => member.offline);

  return (
    <SettingsPage lazy>
      {offline === undefined ? null : (
        <GroupedSection
          footer={m(msg`${{ host: labelOf(offline) ?? m(msg("Environment")) }} is not connected.`)}
        >
          <GroupedRow
            icon="desktopcomputer"
            title={m(msg("Manage environments"))}
            chevron
            onPress={() => navigation.push("Environments", undefined)}
          />
        </GroupedSection>
      )}
      <GroupedSection title={m(msg("Project"))} footer={checkoutCount(members.length, m)}>
        <FieldRow
          placeholder={m(msg("Project name"))}
          defaultValue={displayName}
          onChange={setName}
        />
        <ActionRow
          icon="checkmark.circle"
          title={m(msg("Save project name"))}
          busy={pending}
          disabled={trimmed === "" || trimmed === displayName || !members.every(connected)}
          onPress={() => void update({ title: trimmed })}
        />
      </GroupedSection>
      <GroupedSection
        title={m(msg("Organize"))}
        {...(canOrganize
          ? {}
          : { footer: m(msg("Connect every machine with this project to change this.")) })}
      >
        <ToggleRow
          title={m(msg({ context: "verb, keep the project at the top" })`Pin`)}
          description={m(msg("Pinned projects come first in project pickers."))}
          value={props.group.pinned}
          disabled={!canOrganize || pending}
          onChange={(pinned) => void update({ pinned })}
        />
        <ToggleRow
          title={m(msg("Archive project"))}
          description={m(msg("Hidden from project pickers. Threads and files are kept."))}
          value={props.group.archived}
          disabled={!canOrganize || pending}
          onChange={(archived) => void update({ archived })}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Checkouts"))}>
        {members.flatMap((member) => [
          <TextBlock
            key={`${member.environmentId}:${member.id}`}
            title={labelOf(member) ?? m(msg("Environment"))}
            lines={[member.workspaceRoot]}
          />,
          ...(members.length > 1
            ? [
                <ConfirmRow
                  key={`${member.environmentId}:${member.id}:remove`}
                  icon="minus.circle"
                  title={m(msg("Remove checkout"))}
                  destructive
                  busy={isRemovingAny(removing, [member])}
                  disabled={pending || isRemoving || !connected(member)}
                  {...removalRow(`${member.environmentId}:${member.id}`, [member])}
                />,
              ]
            : []),
        ])}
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
          busy={members.every((member) => isRemovingAny(removing, [member]))}
          disabled={pending || isRemoving || !members.every(connected)}
          {...removalRow("project", members)}
        />
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </SettingsPage>
  );
}
