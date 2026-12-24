import { useAtom } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  defaultProjectIcon,
  hasDefaultProjectIcon,
} from "@t3tools/client-runtime/project-icon-settings";
import { editedIcon, type IconDraft, iconDraft } from "@t3tools/client-runtime/thread-group-editor";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Keyboard, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { IconEditor } from "../../components/IconEditor";
import { ProjectFavicon, ProjectIconView } from "../../components/ProjectFavicon";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { ProblemRow } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useProjectMembersUpdate, useSelectedProject } from "./useSelectedProject";

const MAX_IMAGE_FILES = 50;

/** The icon being edited for each project, kept while the app runs so going back loses nothing. */
const projectIconDraftAtom = Atom.family((groupKey: string) =>
  Atom.make<IconDraft | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:project-icon-draft:${groupKey}`),
  ),
);

function MissingProject() {
  return (
    <Text className="p-5 text-base text-foreground-muted">
      <T>This project is no longer on a connected environment.</T>
    </Text>
  );
}

export function SettingsProjectIconRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const project = useSelectedProject();
  const updateMembers = useProjectMembersUpdate();
  const draftAtom = projectIconDraftAtom(project?.group.key ?? "");
  const [stored, setDraft] = useAtom(draftAtom);
  const [saving, setSaving] = useState(false);
  if (project === null) {
    return (
      <SettingsScreen title={gt`Project icon`}>
        <MissingProject />
      </SettingsScreen>
    );
  }
  const { representative, members, displayName, canEdit } = project;
  const draft = stored ?? iconDraft(representative.projectIcon, displayName);
  const icon = editedIcon(draft, representative.projectIcon);
  const save = async (input: Parameters<typeof updateMembers>[1]) => {
    if (saving) return;
    Keyboard.dismiss();
    setSaving(true);
    const saved = await updateMembers(members, input);
    setSaving(false);
    if (!saved) return;
    // The editor stays usable while this saves; newer edits keep the page and the draft.
    const current = appAtomRegistry.get(draftAtom);
    if (current !== stored) return;
    appAtomRegistry.set(draftAtom, null);
    if (navigation.isFocused()) navigation.goBack();
  };
  return (
    <SettingsScreen
      title={gt`Project icon`}
      confirm={{
        label: gt`Save`,
        disabled: !canEdit || stored === null || !icon,
        loading: saving,
        onPress: () => {
          if (icon) void save({ faviconPath: null, projectIcon: icon });
        },
      }}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <View className="flex-row items-center gap-4 px-2">
          {stored !== null && icon ? (
            <ProjectIconView icon={icon} size={48} />
          ) : (
            <ProjectFavicon
              environmentId={representative.environmentId}
              projectTitle={representative.title}
              workspaceRoot={representative.workspaceRoot}
              faviconPath={representative.faviconPath}
              projectIcon={representative.projectIcon}
              size={48}
            />
          )}
          <Text
            className="min-w-0 flex-1 text-xl font-t3-semibold text-foreground"
            numberOfLines={1}
          >
            {displayName}
          </Text>
        </View>
        <SettingsSection
          footer={
            canEdit ? undefined : gt`This connection cannot change every checkout of this project.`
          }
        >
          <ListRow
            icon="photo"
            label={gt`Choose an image file`}
            disabled={!canEdit || saving}
            onPress={() => navigation.navigate("SettingsProjectIconFile")}
          />
          {members.every(hasDefaultProjectIcon) ? null : (
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Use the automatic icon`}
              disabled={!canEdit || saving}
              onPress={() => void save(defaultProjectIcon)}
            />
          )}
        </SettingsSection>
        <View className="gap-4">
          <IconEditor draft={draft} onChange={setDraft} />
        </View>
      </ScreenScrollView>
    </SettingsScreen>
  );
}

/** Picks an image from the project's folder. Choosing one saves it. */
export function SettingsProjectIconFileRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const project = useSelectedProject();
  const updateMembers = useProjectMembersUpdate();
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const debounced = useDebouncedValue(query.trim(), 150);
  const source = project?.representative;
  const files = useEnvironmentQuery(
    source === undefined
      ? null
      : projectEnvironment.searchEntries({
          environmentId: source.environmentId,
          input: {
            cwd: source.workspaceRoot,
            query: debounced.slice(0, 256),
            limit: MAX_IMAGE_FILES,
            kind: "file",
            imageOnly: true,
          },
        }),
  );
  const choose = async (path: string) => {
    if (project === null || saving !== null) return;
    Keyboard.dismiss();
    setSaving(path);
    const saved = await updateMembers(project.members, { faviconPath: path, projectIcon: null });
    setSaving(null);
    if (!saved) return;
    appAtomRegistry.set(projectIconDraftAtom(project.group.key), null);
    if (navigation.isFocused()) navigation.dispatch(StackActions.pop(2));
  };
  const entries = files.data?.entries ?? [];
  return (
    <SettingsScreen title={gt`Image file`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {source === undefined ? (
          <MissingProject />
        ) : (
          <>
            <SettingsSection>
              <ListInputRow
                accessibilityLabel={gt`Search image files`}
                keyboard="verbatim"
                value={query}
                onChangeText={setQuery}
                placeholder={gt`Search image files`}
              />
            </SettingsSection>
            <SettingsSection
              footer={
                files.data?.truncated
                  ? gt`More files match. Search to narrow them down.`
                  : undefined
              }
            >
              {files.error ? (
                <ProblemRow title={gt`Could not search the project`} reason={files.error} />
              ) : files.data === null ? (
                <ListActionRow label={gt`Looking for images…`} loading onPress={() => undefined} />
              ) : entries.length === 0 ? (
                <Text className="p-4 text-base text-foreground-muted">
                  <T>No image files found.</T>
                </Text>
              ) : (
                entries.map(({ path }) => (
                  <ListActionRow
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
                    label={path.slice(path.lastIndexOf("/") + 1)}
                    description={path}
                    oneLine
                    loading={saving === path}
                    disabled={saving !== null}
                    onPress={() => void choose(path)}
                  />
                ))
              )}
            </SettingsSection>
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
