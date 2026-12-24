import { useAtom, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  checkoutKey,
  checkoutLabels,
  FOLDER_STATE_LABELS,
  type ProjectFolderRow,
  projectFolderRows,
  resolveTrackedFolderInput,
} from "@t3tools/client-runtime/project-folders";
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
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_TRACKED_FOLDERS_MAX, type ProjectTrackedFolder } from "@t3tools/contracts/project";
import { resolvePastedPath } from "@t3tools/shared/path";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { filesystemEnvironment, projectDisk } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { FieldRow, Note, SettingsPage } from "./controls.tsx";
import { ProblemRow } from "./ProblemRow.tsx";
import { useProjectSettings } from "./ProjectIconScreens.tsx";

type Copy = {
  readonly checkout: Pick<EnvironmentProject, "environmentId" | "id">;
  readonly folder: ProjectTrackedFolder;
};

/**
 * Adds a folder to checkouts or takes it out. Only the one folder is sent: the server applies it to
 * its own list, which another client may have changed since this one was read.
 */
function useProjectFolderChange() {
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  /** Resolves the error to show, or null once saved. */
  const write = async (copies: ReadonlyArray<Copy>, kind: "add" | "remove") => {
    if (savingRef.current) return mNow(msg("Another change is still being saved. Try again."));
    savingRef.current = true;
    setSaving(true);
    let error: string | null = null;
    for (const { checkout, folder } of copies) {
      const result = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.update,
        {
          environmentId: checkout.environmentId,
          input: {
            projectId: checkout.id,
            ...(kind === "add"
              ? { trackFolders: [{ path: folder.path, name: folder.name }] }
              : { untrackFolders: [folder.path] }),
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        error = isAtomCommandInterrupted(result)
          ? mNow(msg("The connection dropped before this finished."))
          : (errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
            mNow(msg("An error occurred.")));
        break;
      }
      appAtomRegistry.refresh(projectDisk.folders(checkout));
    }
    savingRef.current = false;
    setSaving(false);
    return error;
  };
  return {
    saving,
    write,
    /** Like `write`, for a row: a failure shows as an alert. */
    change: async (copies: ReadonlyArray<Copy>, kind: "add" | "remove") => {
      const error = await write(copies, kind);
      if (error !== null) alert(mNow(msg("Failed to update repositories")), error);
    },
  };
}

/** The folders a project's agents work in, each once over its checkouts. */
export function ProjectRepositoriesSection(props: {
  readonly groupKey: string;
  readonly members: ReadonlyArray<EnvironmentProject>;
  /** Connected environments where this session may change projects. */
  readonly editableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly labelOf: (project: Pick<EnvironmentProject, "environmentId">) => string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { members } = props;
  const disk = useAtomValue(projectDisk.foldersOf(members));
  const { change, saving } = useProjectFolderChange();
  const checkouts = members.map((checkout, index) => {
    const read = disk[index] ?? null;
    return {
      checkout,
      folders:
        (read === null ? null : AsyncResult.getOrElse(read.list, () => null))?.folders ??
        checkout.trackedFolders ??
        [],
      scanned: read?.scanned ?? [],
      // A change builds on the listed folders, so it waits for the list that follows the last one.
      ready:
        props.editableEnvironmentIds.has(checkout.environmentId) && read?.list.waiting !== true,
      failure: read?.list._tag === "Failure" ? read.list.cause : null,
    };
  });
  const labels = checkoutLabels(
    members,
    (checkout) => props.labelOf(checkout) ?? m(msg("Environment")),
  );
  const labelOf = (checkout: EnvironmentProject) => labels.get(checkout) ?? "";
  const editable = new Set(
    saving ? [] : checkouts.filter((entry) => entry.ready).map((entry) => entry.checkout),
  );
  const open = new Set(
    checkouts
      .filter((entry) => entry.folders.length < PROJECT_TRACKED_FOLDERS_MAX)
      .map((entry) => entry.checkout),
  );
  const addable = members.filter((member) => editable.has(member) && open.has(member));
  const failure = checkouts.find((entry) => entry.failure !== null)?.failure ?? null;
  const detailOf = (row: ProjectFolderRow<EnvironmentProject>) =>
    row.everywhere
      ? {}
      : { detail: row.copies.map(({ checkout }) => labelOf(checkout)).join(", ") };
  const show = async (row: ProjectFolderRow<EnvironmentProject>) => {
    const paths = row.copies.map(({ checkout, folder }) =>
      members.length > 1 ? `${labelOf(checkout)}: ${folder.path}` : folder.path,
    );
    const removable =
      row.kind === "added" && row.copies.every(({ checkout }) => editable.has(checkout));
    const choice = await showAlert(
      row.name,
      [
        paths.join("\n"),
        row.kind === "discovered"
          ? m(msg("It is inside the project folder, so it is always part of the project."))
          : m(
              msg(
                "Agents in this project stop working in it when you remove it. Files on disk are not touched.",
              ),
            ),
      ].join("\n\n"),
      [
        { title: m(msg("Close")), style: "cancel" },
        ...(removable
          ? [
              {
                title: m(msg({ context: "verb, removes a folder from the project" })`Remove`),
                style: "destructive" as const,
              },
            ]
          : []),
      ],
    );
    if (choice === 1) await change(row.copies, "remove");
  };
  const add = (member: EnvironmentProject) =>
    navigation.push("ProjectFolder", {
      groupKey: props.groupKey,
      environmentId: member.environmentId,
      projectId: member.id,
    });
  const [only] = members;
  return (
    <GroupedSection
      title={m(msg("Repositories"))}
      footer={
        open.size === 0
          ? m(msg`A project can cover up to ${{ max: PROJECT_TRACKED_FOLDERS_MAX }} folders.`)
          : m(msg("Repositories in the project folder are included. Add others from anywhere."))
      }
    >
      {projectFolderRows(checkouts).map((row) =>
        row.kind === "suggested" ? (
          <GroupedRow
            key={row.key}
            icon="plus"
            title={m(msg`Add ${{ name: row.name }}`)}
            subtitle={m(msg("In workspace file"))}
            subtitleLines={1}
            {...detailOf(row)}
            disabled={
              !row.copies.every(({ checkout }) => editable.has(checkout) && open.has(checkout))
            }
            onPress={() => void change(row.copies, "add")}
          />
        ) : (
          <GroupedRow
            key={row.key}
            icon="folder"
            title={row.name}
            {...(row.state === "missing" || row.state === "plain"
              ? { subtitle: m(FOLDER_STATE_LABELS[row.state]) }
              : {})}
            {...(row.state === "missing" ? { subtitleColor: theme.danger } : {})}
            subtitleLines={1}
            {...detailOf(row)}
            chevron
            onPress={() => void show(row)}
          />
        ),
      )}
      {members.length === 1 && only ? (
        <GroupedRow
          key="add"
          icon="folder.badge.plus"
          title={m(msg("Add folder"))}
          chevron
          disabled={addable.length === 0}
          onPress={() => add(only)}
        />
      ) : (
        <View key="add">
          <GroupedRow
            icon="folder.badge.plus"
            title={m(msg("Add folder"))}
            disabled={addable.length === 0}
            accessory={<Icon name="chevron.down" size={14} color={theme.chevron} />}
          />
          <MenuOverlay
            accessibilityTitle={m(msg("Add folder"))}
            items={members.map((member) => ({
              id: checkoutKey(member),
              title: labelOf(member),
              group: "environments",
              on: false,
              disabled: !addable.includes(member),
            }))}
            onSelect={(id) => {
              const member = members.find((entry) => checkoutKey(entry) === id);
              if (member !== undefined) add(member);
            }}
          />
        </View>
      )}
      {failure === null ? null : (
        <ProblemRow
          key="failure"
          icon="exclamationmark.triangle"
          title={m(msg("Could not read the folders"))}
          reason={formatQueryError(failure, m)}
        />
      )}
    </GroupedSection>
  );
}

const VISIBLE_FOLDERS = 100;

const NO_LISTING = Atom.make(AsyncResult.initial<never>()).pipe(
  Atom.withLabel("nitro:project-folder:no-listing"),
);

/** The path typed for each checkout, kept while the app runs so going back loses nothing. */
const folderPathDraftAtom = Atom.family((key: string) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`nitro:project-folder-draft:${key}`),
  ),
);

/** Adds a folder from anywhere on a checkout's machine to the project. */
export function ProjectFolderScreen() {
  const { groupKey, environmentId, projectId } = useRoute()
    .params as SettingsRoutes["ProjectFolder"];
  const m = useMessages();
  const navigation = useNavigation();
  const checkout = useProjectSettings(groupKey)?.members.find(
    (member) => member.environmentId === environmentId && member.id === projectId,
  );
  const platform = browsePlatform(
    useAtomValue(environmentServerConfigsAtom).get(environmentId)?.environment.platform.os,
  );
  const canEdit = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canBrowse = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const [draft, setDraft] = useAtom(folderPathDraftAtom(`${environmentId}\n${projectId}`));
  const [error, setError] = useState<string | null>(null);
  // The field keeps its own text, so a folder picked in the list draws a new field.
  const [fieldKey, setFieldKey] = useState(0);
  const { saving, write } = useProjectFolderChange();
  const [browsing] = useState(createBrowseNavigationCoordinator);
  // A folder still loading must not land in the kept path after leaving.
  useEffect(() => () => browsing.invalidate(), [browsing]);
  // A picked folder is not in the field until it loaded; adding would take the one before it.
  const [opening, setOpening] = useState(false);
  const workspaceRoot = checkout?.workspaceRoot ?? "";
  // Repositories next to the project folder are the common case, so the listing starts there.
  const query =
    draft ?? getBrowseParentPath(workspaceRoot) ?? ensureBrowseDirectoryPath(workspaceRoot);
  const browsePath = getFilesystemBrowsePath(query, platform, canBrowse);
  const listing = useAtomValue(
    checkout !== undefined && browsePath.isBrowsing && browsePath.directoryPath.length > 0
      ? filesystemEnvironment.browse({
          environmentId,
          input: { partialPath: browsePath.directoryPath, cwd: workspaceRoot },
        })
      : NO_LISTING,
  );
  if (checkout === undefined) {
    return (
      <SettingsPage>
        <Note>{m(msg("This project is no longer on a connected environment."))}</Note>
      </SettingsPage>
    );
  }
  const listed = AsyncResult.getOrElse(listing, () => null);
  const { visibleEntries, exactEntry } = filterFilesystemBrowseEntries(
    listed?.entries ?? [],
    browsePath.filterQuery,
  );
  const folder = resolveTrackedFolderInput({
    query,
    listedDirectoryPath: listed?.parentPath ?? null,
    exactEntryPath: exactEntry?.fullPath ?? null,
    platform,
  });
  const parentPath = browsePath.canBrowseUp ? browsePath.parentPath : null;
  const hidden = Math.max(0, visibleEntries.length - VISIBLE_FOLDERS);
  const type = (text: string) => {
    if (text === query) return;
    browsing.invalidate();
    setOpening(false);
    const path = resolvePastedPath(query, text);
    setDraft(path);
    // The field keeps its own text, so a pasted path that replaces what was there draws a new one.
    if (path !== text) setFieldKey((key) => key + 1);
    setError(null);
  };
  // Loads the folder before showing it, so the list doesn't blink empty in between.
  const open = (path: string) => {
    setOpening(true);
    void browsing.run(
      async () => {
        await executeAtomQuery(
          appAtomRegistry,
          filesystemEnvironment.browse({
            environmentId,
            input: { partialPath: path, cwd: workspaceRoot },
          }),
          { reportFailure: false, reportDefect: false },
        );
      },
      () => {
        setOpening(false);
        setDraft(path);
        setError(null);
        setFieldKey((key) => key + 1);
      },
    );
  };
  const add = async () => {
    if (folder === null || opening || !canEdit || saving) return;
    dismissKeyboard();
    const failure = await write([{ checkout, folder }], "add");
    if (failure !== null) {
      setError(failure);
      return;
    }
    // A path typed since, after leaving and coming back, is a new one.
    setDraft((current) => (current === draft ? null : current));
    if (navigation.isFocused()) navigation.goBack();
  };
  const footer = !canEdit
    ? m(msg("This connection cannot change every checkout of this project."))
    : canBrowse
      ? null
      : m(msg("This connection cannot browse folders. Enter an absolute path."));
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Add folder")) }}
        confirm={{
          label: m(msg("Add")),
          disabled: folder === null || opening || !canEdit,
          busyLabel: saving ? m(msg("Adding…")) : undefined,
          onPress: () => void add(),
        }}
      />
      <SettingsPage lazy>
        <GroupedSection
          key="path"
          title={m(msg("Folder path"))}
          problem={error ?? undefined}
          {...(footer === null ? {} : { footer })}
        >
          <FieldRow
            key={fieldKey}
            placeholder="/path/to/repository"
            defaultValue={query}
            verbatim
            disabled={saving || !canEdit}
            onChange={type}
          />
        </GroupedSection>
        {canBrowse ? (
          <GroupedSection
            key="browse"
            title={m(msg("Browse folders"))}
            {...(hidden > 0
              ? { footer: m(msg`${{ count: hidden }} more. Keep typing to narrow the list.`) }
              : {})}
          >
            {parentPath === null ? null : (
              <GroupedRow
                key="up"
                icon="arrow.turn.left.up"
                title=".."
                disabled={saving}
                onPress={() => open(parentPath)}
              />
            )}
            {visibleEntries.slice(0, VISIBLE_FOLDERS).map((entry) => (
              <GroupedRow
                key={entry.fullPath}
                icon="folder"
                title={entry.name}
                disabled={saving}
                onPress={() => open(appendBrowsePathSegment(browsePath.directoryPath, entry.name))}
              />
            ))}
            {listing._tag === "Failure" ? (
              <ProblemRow
                key="failure"
                icon="exclamationmark.triangle"
                title={m(msg("Could not list this folder"))}
                reason={formatQueryError(listing.cause, m)}
              />
            ) : listing._tag === "Initial" && browsePath.directoryPath.length > 0 ? (
              <GroupedRow
                key="loading"
                title={m(msg("Loading folders…"))}
                accessory={<ActivityIndicator />}
              />
            ) : null}
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}
