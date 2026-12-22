import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  deriveProjectGroupLabel,
  derivePhysicalProjectKey,
  followRegroupedProject,
  pickableProjectGroups,
  type ProjectGroup,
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
  shellSnapshotSequence,
} from "@t3tools/client-runtime/state/shell";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts";
import { msg, plural, part } from "gt-i18n";
import { useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { AddProjectRoutes, SettingsRoutes } from "../../routes.ts";
import { environmentPresentations, environmentShell } from "../../state/environments.ts";
import {
  projectGroupingSettingsAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { projectEnvironment, projectGroupsAtom } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentProjects,
  environmentThreadShells,
  readUnloadedThreadCount,
} from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  ActionRow,
  ConfirmRow,
  FieldRow,
  Note,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";
import { GROUPING_OPTIONS } from "./PreferencePages.tsx";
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

/** One checkout's grouping rule. It is a preference of this device, so it works offline. */
function CheckoutGroupingRow(props: {
  readonly member: EnvironmentProject;
  readonly environment: string;
  readonly disabled: boolean;
  readonly onSelect: (selection: SidebarProjectGroupingMode | "inherit") => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const settings = useAtomValue(projectGroupingSettingsAtom);
  const selection =
    settings.sidebarProjectGroupingOverrides[derivePhysicalProjectKey(props.member)] ?? "inherit";
  const labelOf = (mode: SidebarProjectGroupingMode) =>
    m(GROUPING_OPTIONS.find((option) => option.mode === mode)!.title);
  return (
    <View>
      <GroupedRow
        title={m(msg("Grouping rule"))}
        subtitle={
          selection === "inherit"
            ? m(msg`Default (${{ mode: labelOf(settings.sidebarProjectGroupingMode) }})`)
            : labelOf(selection)
        }
        disabled={props.disabled}
        accessory={<Icon name="chevron.up.chevron.down" size={12} color={theme.chevron} />}
      />
      {props.disabled ? null : (
        <MenuOverlay
          accessibilityTitle={m(
            msg`Grouping rule for ${{ path: props.member.workspaceRoot }} on ${{ environment: props.environment }}`,
          )}
          items={[
            {
              id: "inherit",
              title: m(msg("Use global default")),
              group: "",
              on: selection === "inherit",
            },
            ...GROUPING_OPTIONS.map((option) => ({
              id: option.mode,
              title: m(option.title),
              group: "",
              on: selection === option.mode,
            })),
          ]}
          onSelect={(id) => {
            const mode = GROUPING_OPTIONS.find((option) => option.mode === id)?.mode;
            if (mode !== undefined || id === "inherit") props.onSelect(mode ?? "inherit");
          }}
        />
      )}
    </View>
  );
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
        unloadedThreadCount: readUnloadedThreadCount(targets, threads),
        snapshotSequence: (environmentId) =>
          shellSnapshotSequence(
            appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)),
          ),
      },
      m,
    );
  // The plan each row was armed with: later renders may hold threads its prompt never counted.
  const armedRemovals = useRef(new Map<string, ReturnType<typeof plan>>());
  const removalRow = (key: string, targets: ReadonlyArray<EnvironmentProject>) => {
    const removal = plan(targets);
    return {
      confirmTitle: removal.confirmationMessage,
      onArm: () => armedRemovals.current.set(key, removal),
      onConfirm: () => {
        const armed = armedRemovals.current.get(key) ?? removal;
        void runAll(targets, (member) =>
          runAtomCommand(appAtomRegistry, projectEnvironment.delete, {
            environmentId: member.environmentId,
            input: { projectId: member.id, force: true, ...armed.confirmedThreads(member) },
          }),
        ).then((removed) => {
          if (removed && targets.length === members.length) navigation.goBack();
        });
      },
    };
  };
  const trimmed = name.trim();
  const setGroupingRule = (
    member: EnvironmentProject,
    selection: SidebarProjectGroupingMode | "inherit",
  ) => {
    void savePreferences({
      projectGroupingOverrides: withProjectGroupingOverride(
        readPreferences().projectGroupingOverrides,
        derivePhysicalProjectKey(member),
        selection,
      ),
    });
    const groupKey = followRegroupedProject({
      groupKey: props.group.key,
      changed: member,
      listed: members,
      projects: appAtomRegistry.get(environmentProjects.projectsAtom),
      settings: appAtomRegistry.get(projectGroupingSettingsAtom),
    });
    if (groupKey !== props.group.key) navigation.setParams({ groupKey });
  };

  return (
    <SettingsPage lazy>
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
      <GroupedSection
        title={m(msg("Checkouts"))}
        footer={m(
          msg(
            "Grouping rule decides how each checkout joins project groups in the sidebar. Changing it can move a checkout to a different project.",
          ),
        )}
      >
        {members.flatMap((member) => [
          <TextBlock
            key={`${member.environmentId}:${member.id}`}
            title={labelOf(member) ?? m(msg("Environment"))}
            lines={[member.workspaceRoot]}
          />,
          <CheckoutGroupingRow
            key={`${member.environmentId}:${member.id}:grouping`}
            member={member}
            environment={labelOf(member) ?? member.environmentId}
            disabled={pending}
            onSelect={(selection) => setGroupingRule(member, selection)}
          />,
          ...(members.length > 1
            ? [
                <ConfirmRow
                  key={`${member.environmentId}:${member.id}:remove`}
                  icon="minus.circle"
                  title={m(msg("Remove checkout"))}
                  destructive
                  disabled={pending || !connected(member)}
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
          disabled={pending || !members.every(connected)}
          {...removalRow("project", members)}
        />
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </SettingsPage>
  );
}
