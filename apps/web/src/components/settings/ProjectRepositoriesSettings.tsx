import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
  suggestedTrackedFolders,
} from "@t3tools/client-runtime/state/projects";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_TRACKED_FOLDERS_MAX, type ProjectTrackedFolder } from "@t3tools/contracts/project";
import type { WorkspaceFolderState } from "@t3tools/contracts/workspaceFolders";
import {
  ChevronRightIcon,
  CornerLeftUpIcon,
  FolderGitIcon,
  FolderIcon,
  PlusIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

import { checkProjectAccess, reportProjectFailure } from "../../hooks/useProjectGroupUpdate";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { textDirection } from "../../textDirection";
import { getEnvironmentBrowsePlatform } from "../CommandPalette.logic";
import { resolveTrackedFolderInput, trackedFolderDisplayPath } from "./trackedFolders.logic";
import { StartTruncatedPath } from "../StartTruncatedPath";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsInset } from "./SettingsInset";
import { SettingsItem } from "./SettingsItem";
import { SettingsNote } from "./SettingsNote";
import { SettingsSection } from "./settingsLayout";

const NO_TRACKED_FOLDERS: ReadonlyArray<ProjectTrackedFolder> = [];
const BROWSE_SUGGESTION_LIMIT = 100;

/** Tracked folder paths belong to one checkout's machine, so each checkout has its own list. */
export function ProjectRepositoriesSettings({
  members,
}: {
  members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const checkouts = members.filter((member) => !member.isScratch);
  const gt = useGT();
  if (checkouts.length === 0) return null;
  if (checkouts.length === 1) return <CheckoutRepositories member={checkouts[0]!} alone />;
  return (
    <SettingsSection id="project-repositories" title={gt`Repositories`}>
      {checkouts.map((member) => (
        <CheckoutRepositories key={member.physicalProjectKey} member={member} />
      ))}
    </SettingsSection>
  );
}

function CheckoutRepositories({
  member,
  alone = false,
}: {
  member: SidebarProjectGroupMember;
  /** The project's only checkout, so the section is about it and does not name it. */
  alone?: boolean;
}) {
  const environmentId = member.environmentId;
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const isConnected = environment?.connection.phase === "connected";
  const canEdit = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const access = useFilesystemReadAccess(environmentId);
  const tracked = member.trackedFolders ?? NO_TRACKED_FOLDERS;
  // Read from disk: the project's own copy of the list can be a moment behind a clone.
  const listQuery = useEnvironmentQuery(
    access.canReadFiles
      ? filesystemEnvironment.listFolders({ environmentId, input: { projectId: member.id } })
      : null,
  );
  const waitList = useAtomQueryRunner(filesystemEnvironment.listFolders, { reportFailure: false });
  const folders: ReadonlyArray<ProjectTrackedFolder & { state?: WorkspaceFolderState }> =
    listQuery.data?.folders ?? tracked;
  // Only a workspace file's folders are offered: the rest is found without asking.
  const scanQuery = useEnvironmentQuery(
    access.canReadFiles
      ? filesystemEnvironment.scanFolders({
          environmentId,
          input: { workspaceRoot: member.workspaceRoot },
        })
      : null,
  );
  const suggested = suggestedTrackedFolders(folders, scanQuery.data?.folders ?? []);
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const [isSaving, setIsSaving] = useState(false);
  const [isAddingFolder, setIsAddingFolder] = useState(false);
  // A save builds on the listed folders, so it waits for the list that follows the last one.
  const disabled = !canEdit || !isConnected || isSaving || listQuery.isPending;
  const gt = useGT();
  const m = useMessages();

  // One folder in or out: the server applies it to its own list, which another client may have
  // changed since this one was read.
  const save = async (
    change: { readonly track: ProjectTrackedFolder } | { readonly untrack: string },
    failureTitle: string,
  ) => {
    if (checkProjectAccess([member], failureTitle, m)) return false;
    setIsSaving(true);
    const result = await updateProject({
      environmentId,
      input: {
        projectId: member.id,
        ...("track" in change
          ? { trackFolders: [{ path: change.track.path, name: change.track.name }] }
          : { untrackFolders: [change.untrack] }),
      },
    });
    setIsSaving(false);
    if (result._tag === "Failure") {
      reportProjectFailure(failureTitle, result, m);
      return false;
    }
    listQuery.refresh();
    return true;
  };

  const addFolder = async (folder: ProjectTrackedFolder) => {
    if (!(await save({ track: folder }, gt`Failed to add folder`))) return;
    // Wait for save's refresh so Add folder is enabled when the dialog returns focus.
    if (access.canReadFiles) await waitList({ environmentId, input: { projectId: member.id } });
    setIsAddingFolder(false);
  };

  const addButton = (
    <Button
      size="sm"
      variant="outline"
      disabled={disabled || folders.length >= PROJECT_TRACKED_FOLDERS_MAX}
      onClick={() => setIsAddingFolder(true)}
    >
      <PlusIcon />
      <T>Add folder</T>
    </Button>
  );
  const list = (
    <>
      {folders.map((folder) => (
        <SettingsItem
          key={folder.path}
          className={alone ? undefined : "px-3"}
          icon={folder.state === "git" ? <FolderGitIcon /> : <FolderIcon />}
          name={folder.name}
          status={
            folder.state === "missing"
              ? {
                  tone: "warning",
                  label: gt({ context: "folder state: not found on disk" })`Missing`,
                }
              : undefined
          }
          detail={
            <code dir="ltr" className="font-mono">
              {trackedFolderDisplayPath(folder.path, member.workspaceRoot)}
            </code>
          }
          actions={
            // A repository inside the project folder is there for as long as it is on disk.
            folder.discovered === true ? null : (
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled}
                aria-label={gt`Remove ${{ name: folder.name }} from the project`}
                onClick={() => void save({ untrack: folder.path }, gt`Failed to remove folder`)}
              >
                <T>Remove</T>
              </Button>
            )
          }
        />
      ))}
      {suggested.map((folder) => (
        <SettingsItem
          key={folder.path}
          className={alone ? undefined : "px-3"}
          muted
          icon={<FolderIcon />}
          name={folder.name}
          status={{ tone: "muted", label: <T>In the workspace file, not added</T> }}
          detail={
            <code dir="ltr" className="font-mono">
              {trackedFolderDisplayPath(folder.path, member.workspaceRoot)}
            </code>
          }
          actions={
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              aria-label={gt`Add ${{ name: folder.name }} to the project`}
              onClick={() => void save({ track: folder }, gt`Failed to add folder`)}
            >
              <T>Add</T>
            </Button>
          }
        />
      ))}
    </>
  );
  const isEmpty = folders.length === 0 && suggested.length === 0;
  const problem = listQuery.error ? (
    <div className="py-3">
      <SettingsNote tone="warning">{listQuery.error}</SettingsNote>
    </div>
  ) : null;
  const dialog = isAddingFolder ? (
    <AddTrackedFolderDialog
      environmentId={environmentId}
      workspaceRoot={member.workspaceRoot}
      platform={getEnvironmentBrowsePlatform(environment?.serverConfig?.environment.platform.os)}
      canBrowse={access.canReadFiles}
      busy={isSaving || listQuery.isPending}
      onAdd={(folder) => void addFolder(folder)}
      onClose={() => setIsAddingFolder(false)}
    />
  ) : null;

  if (alone) {
    return (
      <SettingsSection id="project-repositories" title={gt`Repositories`} headerAction={addButton}>
        {isEmpty ? (
          <SettingsEmpty>
            <T>
              Repositories inside the project folder are found on their own. Add a folder to bring
              in one from somewhere else.
            </T>
          </SettingsEmpty>
        ) : (
          list
        )}
        {problem}
        {dialog}
      </SettingsSection>
    );
  }
  return (
    <SettingsItem
      name={member.environmentLabel ?? gt`Environment`}
      detail={<span dir="ltr">{member.workspaceRoot}</span>}
      actions={addButton}
    >
      {isEmpty ? null : <SettingsInset divided>{list}</SettingsInset>}
      {problem}
      {dialog}
    </SettingsItem>
  );
}

function AddTrackedFolderDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly platform: string;
  readonly canBrowse: boolean;
  readonly busy: boolean;
  readonly onAdd: (folder: ProjectTrackedFolder) => void;
  readonly onClose: () => void;
}) {
  const inputId = useId();
  // Repositories next to the project folder are the common case, so the listing starts there.
  const [query, setQuery] = useState(
    () =>
      getBrowseParentPath(props.workspaceRoot) ?? ensureBrowseDirectoryPath(props.workspaceRoot),
  );
  const browsePath = getFilesystemBrowsePath(query, props.platform, props.canBrowse);
  const browseQuery = useEnvironmentQuery(
    browsePath.isBrowsing && browsePath.directoryPath.length > 0
      ? filesystemEnvironment.browse({
          environmentId: props.environmentId,
          input: { partialPath: browsePath.directoryPath, cwd: props.workspaceRoot },
        })
      : null,
  );
  const { visibleEntries, exactEntry } = filterFilesystemBrowseEntries(
    browseQuery.data?.entries ?? [],
    browsePath.filterQuery,
  );
  const folder = resolveTrackedFolderInput({
    query,
    listedDirectoryPath: browseQuery.data?.parentPath ?? null,
    exactEntryPath: exactEntry?.fullPath ?? null,
    platform: props.platform,
  });
  const parentPath = browsePath.canBrowseUp ? browsePath.parentPath : null;
  const hiddenCount = Math.max(0, visibleEntries.length - BROWSE_SUGGESTION_LIMIT);
  const rowClassName =
    "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (folder && !props.busy) props.onAdd(folder);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Add folder</T>
            </DialogTitle>
            <DialogDescription>
              <T>A repository or folder anywhere on this project's machine.</T>
            </DialogDescription>
            <div className="flex flex-col gap-1.5 pt-2">
              <Label htmlFor={inputId}>
                <T>Folder path</T>
              </Label>
              <Input
                id={inputId}
                font="mono"
                dir="ltr"
                autoComplete="off"
                spellCheck={false}
                placeholder="/path/to/repository"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
            </div>
          </DialogHeader>
          <DialogPanel>
            <div className="-mx-2 mb-3 flex max-h-60 flex-col overflow-y-auto">
              {parentPath !== null ? (
                <button type="button" className={rowClassName} onClick={() => setQuery(parentPath)}>
                  <CornerLeftUpIcon className="size-4 shrink-0 text-muted-foreground" />
                  <T>Folder above</T>
                </button>
              ) : null}
              {visibleEntries.slice(0, BROWSE_SUGGESTION_LIMIT).map((entry) => (
                <button
                  key={entry.fullPath}
                  type="button"
                  className={rowClassName}
                  onClick={() =>
                    setQuery(appendBrowsePathSegment(browsePath.directoryPath, entry.name))
                  }
                >
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate" dir={textDirection(entry.name)}>
                    {entry.name}
                  </span>
                  <ChevronRightIcon
                    aria-hidden
                    className="ms-auto size-3.5 shrink-0 text-muted-foreground/60 rtl:rotate-180"
                  />
                </button>
              ))}
              {browseQuery.error ? (
                <p role="alert" className="px-2 py-1.5 text-sm text-muted-foreground">
                  {browseQuery.error}
                </p>
              ) : browseQuery.isPending && browseQuery.data === null ? (
                <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>Loading folders…</T>
                </p>
              ) : hiddenCount > 0 ? (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">
                  <T>
                    <Var>{hiddenCount}</Var> more. Keep typing to narrow the list.
                  </T>
                </p>
              ) : !props.canBrowse ? (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">
                  <T>This connection cannot browse folders. Enter an absolute path.</T>
                </p>
              ) : null}
            </div>
            <SettingsInset className="space-y-1">
              <p className="text-xs text-muted-foreground">
                <T>Folder to add</T>
              </p>
              <div className="flex min-h-10 min-w-0 items-center gap-2.5">
                <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                {folder ? (
                  <div className="min-w-0">
                    <p dir={textDirection(folder.name)} className="truncate text-sm font-medium">
                      {folder.name}
                    </p>
                    <StartTruncatedPath
                      path={folder.path}
                      className="block font-mono text-xs text-muted-foreground"
                    />
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    <T>Open a folder above or enter its full path.</T>
                  </p>
                )}
              </div>
            </SettingsInset>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={folder === null || props.busy}>
              <T>Add folder</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
