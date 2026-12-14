import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  deriveProjectGroupLabel,
  pickableProjectGroups,
  type ProjectGroup,
} from "@t3tools/client-runtime/state/project-grouping";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { msg, plural, part } from "gt-i18n";
import { useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { AddProjectRoutes, SettingsRoutes } from "../../routes.ts";
import { environmentPresentations, environmentSnapshotAtom } from "../../state/environments.ts";
import { projectEnvironment, projectGroupsAtom } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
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

export function ProjectsScreen() {
  const navigation = useNavigation<Navigation>();
  const m = useMessages();
  const groups = useAtomValue(projectGroupsAtom);
  const open = pickableProjectGroups(groups);
  const archived = groups.filter((group) => group.archived);
  const row = (group: ProjectGroup<EnvironmentProject>) => (
    <GroupedRow
      key={group.key}
      icon={group.pinned ? "pin" : "folder"}
      title={group.label}
      subtitle={checkoutCount(group.members.length, m)}
      chevron
      onPress={() => navigation.push("Project", { groupKey: group.key })}
    />
  );
  return (
    <SettingsPage>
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
      <SettingsPage>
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
  const connected = (project: EnvironmentProject) =>
    presentations.get(project.environmentId)?.connection.phase === "connected";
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
    planProjectRemoval(
      {
        members: targets.map((member) => ({ ...member, environmentLabel: labelOf(member) })),
        groupMemberCount: members.length,
        hasOtherMembers: false,
        displayName,
        threads,
        olderSettledBefore: (environmentId) =>
          appAtomRegistry.get(environmentSnapshotAtom(environmentId))?.olderSettled?.before,
        honorsConfirmedThreads: (environmentId) =>
          presentations.get(environmentId)?.serverConfig?.environment.capabilities
            .projectDeleteConfirmedThreads === true,
      },
      m,
    );
  // The plan of the first tap: threads that arrive while a row is armed are not part of it.
  const [armedPlans, setArmedPlans] = useState<ReadonlyMap<string, ReturnType<typeof plan>>>(
    new Map(),
  );
  const removal = (key: string, targets: ReadonlyArray<EnvironmentProject>) => ({
    confirmTitle: (armedPlans.get(key) ?? plan(targets)).confirmationMessage,
    onArm: () => setArmedPlans((plans) => new Map(plans).set(key, plan(targets))),
    onConfirm: () => {
      const authorizations = (armedPlans.get(key) ?? plan(targets)).deleteAuthorizations(threads);
      // An older server cannot bound the delete; the disarmed row asks again with the new count.
      if (authorizations === null) return;
      void runAll(targets, (member) =>
        runAtomCommand(appAtomRegistry, projectEnvironment.delete, {
          environmentId: member.environmentId,
          input: { projectId: member.id, ...authorizations[targets.indexOf(member)]! },
        }),
      ).then((removed) => {
        if (removed && targets.length === members.length) navigation.goBack();
      });
    },
  });
  const trimmed = name.trim();

  return (
    <SettingsPage>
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
                  disabled={pending || !connected(member)}
                  {...removal(`${member.environmentId}:${member.id}`, [member])}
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
          disabled={pending || !members.every(connected)}
          {...removal("project", members)}
        />
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </SettingsPage>
  );
}
