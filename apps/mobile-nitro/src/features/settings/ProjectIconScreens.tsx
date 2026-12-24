import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  defaultProjectIcon,
  hasDefaultProjectIcon,
} from "@t3tools/client-runtime/project-icon-settings";
import { deriveProjectGroupLabel } from "@t3tools/client-runtime/state/project-grouping";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { editedIcon, type IconDraft, iconDraft } from "@t3tools/client-runtime/thread-group-editor";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useEffect, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { projectEnvironment, projectGroupsAtom } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { IconEditor } from "../../ui/IconEditor.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ProjectFavicon, ProjectIconView } from "../../ui/ProjectFavicon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { FieldRow, Note, SettingsPage } from "./controls.tsx";
import { ProblemRow } from "./ProblemRow.tsx";

const MAX_IMAGE_FILES = 50;

/** The icon being edited for each project, kept while the app runs so going back loses nothing. */
const projectIconDraftAtom = Atom.family((groupKey: string) =>
  Atom.make<IconDraft | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`nitro:project-icon-draft:${groupKey}`),
  ),
);

type ProjectUpdate = Partial<{
  title: string;
  faviconPath: string | null;
  projectIcon: ProjectIconOverride | null;
}>;

/** Writes one update to each checkout, one machine at a time, stopping at the first failure. */
export async function updateProjectMembers(
  members: ReadonlyArray<EnvironmentProject>,
  input: ProjectUpdate | ((member: EnvironmentProject) => ProjectUpdate),
): Promise<boolean> {
  for (const member of members) {
    if (!readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope)) {
      alert(
        mNow(msg("Failed to update project")),
        mNow(msg("This connection can no longer change it.")),
      );
      return false;
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.update,
      {
        environmentId: member.environmentId,
        input: { projectId: member.id, ...(typeof input === "function" ? input(member) : input) },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") continue;
    if (!isAtomCommandInterrupted(result)) {
      alert(
        mNow(msg`Failed to update "${{ project: member.title }}"`),
        atomCommandFailureMessage(result, mNow),
      );
    }
    return false;
  }
  return true;
}

const editableProjectEnvironmentsAtom = Atom.make(
  (get) =>
    new Set(
      get(projectGroupsAtom)
        .flatMap((group) => group.members.map(({ project }) => project.environmentId))
        .filter((id) =>
          sessionHasScope(
            get(environmentSession.sessionStateAtom(id)),
            AuthOrchestrationOperateScope,
          ),
        ),
    ),
).pipe(Atom.withLabel("nitro:editable-project-environments"));

/** A project group with what its settings pages need, or null once it is gone. */
export function useProjectSettings(groupKey: string) {
  const editable = useAtomValue(editableProjectEnvironmentsAtom);
  const group = useAtomValue(projectGroupsAtom).find((entry) => entry.key === groupKey);
  const representative = group?.members[0]?.project;
  if (group === undefined || representative === undefined) return null;
  const members = group.members.map((member) => member.project);
  return {
    members,
    representative,
    displayName: deriveProjectGroupLabel({ groupKey, representative, members }),
    canEdit: members.every((member) => editable.has(member.environmentId)),
  };
}

function MissingProject() {
  const m = useMessages();
  return (
    <SettingsPage>
      <Note>{m(msg("This project is no longer on a connected environment."))}</Note>
    </SettingsPage>
  );
}

export function ProjectIconScreen() {
  const { groupKey } = useRoute().params as SettingsRoutes["ProjectIcon"];
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const project = useProjectSettings(groupKey);
  const draftAtom = projectIconDraftAtom(groupKey);
  const [stored, setDraft] = useAtom(draftAtom);
  const [saving, setSaving] = useState(false);
  if (project === null) return <MissingProject />;
  const { representative, members, displayName, canEdit } = project;
  const draft = stored ?? iconDraft(representative.projectIcon, displayName);
  const icon = editedIcon(draft, representative.projectIcon);
  const save = async (input: Parameters<typeof updateProjectMembers>[1]) => {
    if (saving) return;
    dismissKeyboard();
    setSaving(true);
    const saved = await updateProjectMembers(members, input);
    setSaving(false);
    if (!saved) return;
    // The editor stays usable while this saves; newer edits keep the page and the draft.
    const current = appAtomRegistry.get(draftAtom);
    if (current !== stored) return;
    appAtomRegistry.set(draftAtom, null);
    if (navigation.isFocused()) navigation.goBack();
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Project icon")) }}
        confirm={{
          label: m(msg("Save")),
          disabled: !canEdit || stored === null || !icon,
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          onPress: () => {
            if (icon) void save({ faviconPath: null, projectIcon: icon });
          },
        }}
      />
      <SettingsPage lazy>
        <View
          key="preview"
          layout={{ flexDirection: "row", alignItems: "center", gap: 16, paddingHorizontal: 8 }}
        >
          {stored !== null && icon ? (
            <ProjectIconView icon={icon} size={48} />
          ) : (
            <ProjectFavicon
              environmentId={representative.environmentId}
              projectTitle={representative.title}
              workspaceRoot={representative.workspaceRoot}
              faviconPath={representative.faviconPath ?? null}
              projectIcon={representative.projectIcon ?? null}
              size={48}
            />
          )}
          <Text
            fontSize={20}
            fontWeight="semibold"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1 }}
          >
            {displayName}
          </Text>
        </View>
        <GroupedSection
          key="actions"
          {...(canEdit
            ? {}
            : { footer: m(msg("This connection cannot change every checkout of this project.")) })}
        >
          <GroupedRow
            icon="photo"
            title={m(msg("Choose an image file"))}
            chevron
            disabled={!canEdit || saving}
            onPress={() => navigation.push("ProjectIconFile", { groupKey })}
          />
          {members.every(hasDefaultProjectIcon) ? null : (
            <GroupedRow
              icon="arrow.uturn.backward"
              title={m(msg("Use the automatic icon"))}
              disabled={!canEdit || saving}
              onPress={() => void save(defaultProjectIcon)}
            />
          )}
        </GroupedSection>
        <View key="editor" layout={{ gap: 14 }}>
          <IconEditor draft={draft} onChange={setDraft} />
        </View>
      </SettingsPage>
    </View>
  );
}

const NO_FILES = Atom.make(AsyncResult.initial<never>()).pipe(
  Atom.withLabel("nitro:project-icon-files:none"),
);

/** Picks an image from the project's folder. Choosing one saves it. */
export function ProjectIconFileScreen() {
  const { groupKey } = useRoute().params as SettingsRoutes["ProjectIconFile"];
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const project = useProjectSettings(groupKey);
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim().slice(0, 256)), 150);
    return () => clearTimeout(timer);
  }, [typed]);
  const source = project?.representative;
  const result = useAtomValue(
    source === undefined
      ? NO_FILES
      : projectEnvironment.searchEntries({
          environmentId: source.environmentId,
          input: {
            cwd: source.workspaceRoot,
            query,
            limit: MAX_IMAGE_FILES,
            kind: "file",
            imageOnly: true,
          },
        }),
  );
  if (project === null || source === undefined) return <MissingProject />;
  const choose = async (path: string) => {
    if (saving !== null) return;
    dismissKeyboard();
    setSaving(path);
    const saved = await updateProjectMembers(project.members, {
      faviconPath: path,
      projectIcon: null,
    });
    setSaving(null);
    if (!saved) return;
    appAtomRegistry.set(projectIconDraftAtom(groupKey), null);
    if (navigation.isFocused()) navigation.pop(2);
  };
  const files = AsyncResult.getOrElse(result, () => null);
  return (
    <SettingsPage lazy>
      <GroupedSection key="search">
        <FieldRow
          placeholder={m(msg("Search image files"))}
          defaultValue=""
          verbatim
          onChange={setTyped}
        />
      </GroupedSection>
      <GroupedSection
        key="files"
        {...(files?.truncated === true
          ? { footer: m(msg("More files match. Search to narrow them down.")) }
          : {})}
      >
        {result._tag === "Failure" ? (
          <ProblemRow
            title={m(msg("Could not search the project"))}
            reason={atomCommandFailureMessage(result, m)}
          />
        ) : files === null ? (
          <GroupedRow title={m(msg("Looking for images…"))} disabled />
        ) : files.entries.length === 0 ? (
          <GroupedRow title={m(msg("No image files found."))} disabled />
        ) : (
          files.entries.map(({ path }) => (
            <GroupedRow
              key={path}
              leading={
                <ProjectFavicon
                  environmentId={source.environmentId}
                  projectTitle={path}
                  workspaceRoot={source.workspaceRoot}
                  faviconPath={path}
                  size={24}
                />
              }
              title={path.slice(path.lastIndexOf("/") + 1)}
              subtitle={path}
              subtitleLines={1}
              {...(saving === path ? { detail: m(msg("Saving…")) } : {})}
              disabled={saving !== null}
              onPress={() => void choose(path)}
            />
          ))
        )}
      </GroupedSection>
    </SettingsPage>
  );
}
