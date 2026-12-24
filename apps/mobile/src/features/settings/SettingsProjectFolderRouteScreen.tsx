import { useAtom } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { resolveTrackedFolderInput } from "@t3tools/client-runtime/project-folders";
import {
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  browsePlatform,
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
} from "@t3tools/client-runtime/state/projects";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolvePastedPath } from "@t3tools/shared/path";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Keyboard } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useServerConfigs } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { ProblemRow } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useProjectFolderChange } from "./useProjectFolderChange";
import { useSelectedProject } from "./useSelectedProject";

const VISIBLE_FOLDERS = 100;

/** The path typed for each checkout, kept while the app runs so going back loses nothing. */
const folderPathDraftAtom = Atom.family((key: string) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:project-folder-draft:${key}`),
  ),
);

/** Adds a folder from anywhere on a checkout's machine to the project. */
export function SettingsProjectFolderRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }>) {
  const { environmentId, projectId } = route.params;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const project = useSelectedProject();
  const checkout = project?.members.find(
    (member) => member.environmentId === environmentId && member.id === projectId,
  );
  const platform = browsePlatform(
    useServerConfigs().get(environmentId)?.environment.platform.os ?? null,
  );
  const canEdit = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canBrowse = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const [draft, setDraft] = useAtom(folderPathDraftAtom(`${environmentId}\n${projectId}`));
  const [error, setError] = useState<string | null>(null);
  const { saving, write } = useProjectFolderChange();
  const [browsing] = useState(createBrowseNavigationCoordinator);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a folder still loading must not land in the kept path after leaving
  useEffect(() => () => browsing.invalidate(), [browsing]);
  // A picked folder is not in the field until it loaded; adding would take the one before it.
  const [opening, setOpening] = useState(false);
  const loadFolder = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });
  const workspaceRoot = checkout?.workspaceRoot ?? "";
  // Repositories next to the project folder are the common case, so the listing starts there.
  const query =
    draft ?? getBrowseParentPath(workspaceRoot) ?? ensureBrowseDirectoryPath(workspaceRoot);
  const browsePath = getFilesystemBrowsePath(query, platform, canBrowse);
  const listing = useEnvironmentQuery(
    checkout !== undefined && browsePath.isBrowsing && browsePath.directoryPath.length > 0
      ? filesystemEnvironment.browse({
          environmentId,
          input: { partialPath: browsePath.directoryPath, cwd: workspaceRoot },
        })
      : null,
  );
  if (checkout === undefined) {
    return (
      <SettingsScreen title={gt`Add folder`}>
        <Text className="p-5 text-base text-foreground-muted">
          <T>This project is no longer on a connected environment.</T>
        </Text>
      </SettingsScreen>
    );
  }
  const { visibleEntries, exactEntry } = filterFilesystemBrowseEntries(
    listing.data?.entries ?? [],
    browsePath.filterQuery,
  );
  const folder = resolveTrackedFolderInput({
    query,
    listedDirectoryPath: listing.data?.parentPath ?? null,
    exactEntryPath: exactEntry?.fullPath ?? null,
    platform,
  });
  const parentPath = browsePath.canBrowseUp ? browsePath.parentPath : null;
  const hidden = Math.max(0, visibleEntries.length - VISIBLE_FOLDERS);
  const type = (path: string) => {
    browsing.invalidate();
    setOpening(false);
    setDraft(path);
    setError(null);
  };
  // Loads the folder before showing it, so the list doesn't blink empty in between.
  const open = (path: string) => {
    setOpening(true);
    void browsing.run(
      async () => {
        await loadFolder({ environmentId, input: { partialPath: path, cwd: workspaceRoot } });
      },
      () => {
        setOpening(false);
        setDraft(path);
        setError(null);
      },
    );
  };
  const add = async () => {
    if (folder === null || opening || !canEdit || saving) return;
    Keyboard.dismiss();
    const failure = await write([{ checkout, folder }], "add");
    if (failure !== null) {
      setError(failure);
      return;
    }
    // A path typed since, after leaving and coming back, is a new one.
    setDraft((current) => (current === draft ? null : current));
    if (navigation.isFocused()) navigation.goBack();
  };
  return (
    <SettingsScreen
      title={gt`Add folder`}
      confirm={{
        label: gt`Add`,
        disabled: folder === null || opening || !canEdit,
        loading: saving,
        onPress: () => void add(),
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
        <SettingsSection
          title={gt`Folder path`}
          problem={error ?? undefined}
          footer={
            canEdit
              ? canBrowse
                ? undefined
                : gt`This connection cannot browse folders. Enter an absolute path.`
              : gt`This connection cannot change every checkout of this project.`
          }
        >
          <ListInputRow
            accessibilityLabel={gt`Folder path`}
            keyboard="verbatim"
            value={query}
            onChangeText={(next) => type(resolvePastedPath(query, next))}
            placeholder="/path/to/repository"
            disabled={saving || !canEdit}
            returnKeyType="done"
            onSubmit={() => void add()}
          />
        </SettingsSection>
        {canBrowse ? (
          <SettingsSection
            title={gt`Browse folders`}
            footer={
              hidden > 0
                ? gt`${{ count: hidden }} more. Keep typing to narrow the list.`
                : undefined
            }
          >
            {parentPath === null ? null : (
              <ListActionRow
                icon="arrow.turn.left.up"
                label=".."
                disabled={saving}
                onPress={() => open(parentPath)}
              />
            )}
            {visibleEntries.slice(0, VISIBLE_FOLDERS).map((entry) => (
              <ListActionRow
                key={entry.fullPath}
                icon="folder"
                label={entry.name}
                oneLine
                disabled={saving}
                onPress={() => open(appendBrowsePathSegment(browsePath.directoryPath, entry.name))}
              />
            ))}
            {listing.error !== null ? (
              <ProblemRow
                icon="exclamationmark.triangle"
                title={gt`Could not list this folder`}
                reason={listing.error}
              />
            ) : listing.isPending && listing.data === null ? (
              <ListActionRow label={gt`Loading folders…`} loading onPress={() => undefined} />
            ) : null}
          </SettingsSection>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
