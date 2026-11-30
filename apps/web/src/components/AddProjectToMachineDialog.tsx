import { m } from "../i18n/messages";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useParams } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  getAddProjectInitialQuery,
  getCloneDestinationForPickedFolder,
  getCloneDestinationPath,
  getCloneDirectoryLeafName,
  getCloneDirectoryPath,
} from "@t3tools/client-runtime/operations/projects";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
  isExplicitRelativeProjectPath,
} from "@t3tools/client-runtime/state/projects";
import { isAbsolutePath, resolvePastedPath } from "@t3tools/shared/path";
import {
  type EnvironmentId,
  type ProjectIgnoredFile,
  type ScopedProjectRef,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import {
  type CloneProtocol,
  cloneUrlForProtocol,
  cloneUrlProtocol,
  withoutRemoteUrlCredentials,
} from "@t3tools/shared/cloneUrl";
import { ArrowRightIcon, FolderIcon, FolderOpenIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { T, useGT, Var } from "gt-react";
import { create } from "zustand";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useAddProjectTargets } from "../hooks/useAddProjectTargets";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useLogicalProjectEnvironments } from "../hooks/useLogicalProjectEnvironments";
import {
  COPIED_FILES_MAX_COUNT,
  COPYABLE_FILE_MAX_BYTES,
  addProjectToMachine,
  isDefaultCopiedFile,
} from "../lib/addProjectToMachine";
import { formatBytes } from "../lib/formatBytes";
import { seedDraftModelSelection } from "../lib/seedDraftModelSelection";
import { isWindowsPlatform, newProjectId } from "../lib/utils";
import { readProject, subscribeProject, useProject } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "../state/filesystem";
import { holdProjectCloneToasts, silenceProjectCloneToasts } from "../state/projectClones";
import { projectEnvironment } from "../state/projects";
import { useDebouncedValue } from "../state/queries";
import { useEnvironmentQuery } from "../state/query";
import { getEnvironmentBrowsePlatform } from "./CommandPalette.logic";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { MiddleTruncate } from "./ui/middle-truncate";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Toggle, ToggleGroup } from "./ui/toggle-group";

interface AddProjectToMachineRequest {
  readonly projectRef: ScopedProjectRef;
  readonly targetEnvironmentId: EnvironmentId | null;
  readonly onReady?: (target: ScopedProjectRef) => void;
}

const FOLDER_LIST_LIMIT = 100;

const useRequest = create<{ request: AddProjectToMachineRequest | null; session: number }>(() => ({
  request: null,
  session: 0,
}));

let endRequestWithProject: (() => void) | null = null;

/** Opens the dialog that clones a project onto another connected machine. */
export function openAddProjectToMachine(request: AddProjectToMachineRequest) {
  if (readProject(request.projectRef) === null) return;
  endRequestWithProject?.();
  // The request ends when its project goes away, so a project that comes back
  // later cannot reopen a dialog nobody asked for.
  endRequestWithProject = subscribeProject(request.projectRef, (project) => {
    if (project === null) close();
  });
  useRequest.setState((state) => ({ request, session: state.session + 1 }));
}

function close() {
  endRequestWithProject?.();
  endRequestWithProject = null;
  useRequest.setState({ request: null });
}

export function AddProjectToMachineDialogHost() {
  const request = useRequest((state) => state.request);
  const session = useRequest((state) => state.session);
  return request ? <AddProjectToMachineDialog key={session} request={request} /> : null;
}

function AddProjectToMachineDialog({ request }: { request: AddProjectToMachineRequest }) {
  const gt = useGT();
  const id = useId();
  const project = useProject(request.projectRef);
  const handleNewThread = useNewThreadHandler();
  const { draftId: routeDraftId } = useParams({ strict: false });
  const { environments } = useEnvironments();
  const logicalEnvironments = useLogicalProjectEnvironments(project, false);
  const availableTargets = useAddProjectTargets(project, logicalEnvironments);
  const targets = request.onReady
    ? availableTargets.filter((target) => target.environmentId === request.targetEnvironmentId)
    : availableTargets;
  const [targetId, setTargetId] = useState(request.targetEnvironmentId);
  const target = targets.find((t) => t.environmentId === targetId) ?? targets[0] ?? null;
  const source = environments.find((env) => env.environmentId === request.projectRef.environmentId);
  // An environment on an older version reports the remote URL as configured, login included.
  const sourceUrl = withoutRemoteUrlCredentials(
    project?.repositoryIdentity?.origin?.remoteUrl ??
      project?.repositoryIdentity?.locator.remoteUrl ??
      "",
  );
  const [protocol, setProtocol] = useState<CloneProtocol | null>(() => cloneUrlProtocol(sourceUrl));
  const sshUrl = cloneUrlForProtocol(sourceUrl, "ssh");
  const httpsUrl = cloneUrlForProtocol(sourceUrl, "https");
  const remoteUrl =
    (protocol === "ssh" ? sshUrl : protocol === "https" ? httpsUrl : null) ?? sourceUrl;

  const targetEnvironment = environments.find((env) => env.environmentId === target?.environmentId);
  const platform = getEnvironmentBrowsePlatform(
    targetEnvironment?.serverConfig?.environment.platform.os,
  );
  const ghqCloneLayout = targetEnvironment?.serverConfig?.settings.ghqCloneLayout === true;
  const defaultPath = getCloneDestinationPath(
    getAddProjectInitialQuery(targetEnvironment?.serverConfig?.settings.addProjectBaseDirectory),
    getCloneDirectoryPath(sourceUrl, ghqCloneLayout),
  );
  const [pathByTarget, setPathByTarget] = useState<Partial<Record<EnvironmentId, string>>>({});
  const [browseTargetId, setBrowseTargetId] = useState<EnvironmentId | null>(null);
  const browseButton = useRef<HTMLButtonElement>(null);
  const browsing = target !== null && target.environmentId === browseTargetId;
  const destinationPath = (target && pathByTarget[target.environmentId]) ?? defaultPath;
  const setDestinationPath = (path: string) => {
    if (target) setPathByTarget((paths) => ({ ...paths, [target.environmentId]: path }));
  };
  const closeFolderPicker = () => {
    setBrowseTargetId(null);
    browseButton.current?.focus();
  };

  const capabilities = source?.serverConfig?.environment.capabilities;
  const canListFiles = capabilities?.ignoredFileListing === true;
  const canSearchFiles = canListFiles && capabilities?.ignoredFileSearch === true;
  const allIgnoredFiles = useEnvironmentQuery(
    project && canListFiles
      ? projectEnvironment.listIgnoredFiles({
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot },
        })
      : null,
  );
  const [fileQuery, setFileQuery] = useState("");
  const sentFileQuery = useDebouncedValue(fileQuery.trim(), 120);
  const searching = canSearchFiles && sentFileQuery.length > 0;
  const searchedFiles = useEnvironmentQuery(
    project && searching
      ? projectEnvironment.listIgnoredFiles({
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot, query: sentFileQuery },
        })
      : null,
  );
  const ignoredFiles = searching ? searchedFiles : allIgnoredFiles;
  const files = ignoredFiles.data?.files ?? [];
  // Keyed by path with the file kept, so picks made under one search survive the next.
  const [selected, setSelected] = useState<ReadonlyMap<string, ProjectIgnoredFile> | null>(null);
  const selectedFiles = selected ?? defaultSelection(allIgnoredFiles.data?.files ?? []);
  const copyable = files.filter((file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES);
  const allCopyableSelected = copyable.every((file) => selectedFiles.has(file.path));
  const atSelectionLimit = selectedFiles.size >= COPIED_FILES_MAX_COUNT;
  const selectedBytes = [...selectedFiles.values()].reduce(
    (total, file) => total + file.byteLength,
    0,
  );

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The project or every target can vanish while the dialog is open. Submitting
  // before the file list loads would silently skip the default .env copies.
  const unavailable =
    project === null ||
    target === null ||
    (canListFiles && allIgnoredFiles.data === null && allIgnoredFiles.error === null);
  const toggleFile = (file: ProjectIgnoredFile, checked: boolean) => {
    const next = new Map(selectedFiles);
    if (!checked) next.delete(file.path);
    else if (!atSelectionLimit) next.set(file.path, file);
    setSelected(next);
  };
  const toggleShownFiles = () => {
    const next = new Map(selectedFiles);
    for (const file of copyable) {
      if (allCopyableSelected) next.delete(file.path);
      else if (next.size < COPIED_FILES_MAX_COUNT) next.set(file.path, file);
    }
    setSelected(next);
  };

  // Lands the user on the new machine right away; its composer shows the clone
  // and holds sends until it finishes. A draft open on the source project moves
  // over with whatever was typed in it.
  const openClonedProject = (targetRef: ScopedProjectRef) => {
    const drafts = useComposerDraftStore.getState();
    const draftId = routeDraftId as DraftId | undefined;
    const draft = draftId ? drafts.getDraftSession(draftId) : null;
    if (
      draftId &&
      draft &&
      !draft.promotedTo &&
      draft.environmentId === request.projectRef.environmentId &&
      draft.projectId === request.projectRef.projectId
    ) {
      drafts.setDraftThreadContext(draftId, {
        projectRef: targetRef,
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
      });
      seedDraftModelSelection(draftId, targetRef);
      return;
    }
    void handleNewThread(targetRef);
  };

  const submit = async () => {
    if (!project || !target || submitting || browsing) return;
    if (destinationPath.trim().length === 0) {
      setError(gt("Choose a folder on the other machine."));
      return;
    }
    setSubmitting(true);
    setError(null);
    const requestedId = newProjectId();
    // The clone list can arrive before the start reply.
    const releaseToastHold = holdProjectCloneToasts(
      scopeProjectRef(target.environmentId, requestedId),
    );
    try {
      const projectId = await addProjectToMachine(
        {
          source: { environmentId: project.environmentId, cwd: project.workspaceRoot },
          subdirectory: projectSubdirectory(
            project.repositoryIdentity?.rootPath,
            project.workspaceRoot,
          ),
          target: { environmentId: target.environmentId, label: target.label },
          projectId: requestedId,
          title: project.title,
          remoteUrl,
          destinationPath: destinationPath.trim(),
          files: [...selectedFiles.keys()],
        },
        request.onReady ? { waitUntilReady: true } : undefined,
      );
      if (useRequest.getState().request === request) {
        const targetRef = scopeProjectRef(target.environmentId, projectId);
        close();
        if (request.onReady) request.onReady(targetRef);
        else {
          silenceProjectCloneToasts(targetRef);
          openClonedProject(targetRef);
        }
      }
    } catch (cause) {
      setError(thrownErrorMessage(cause, m) ?? gt("Could not start the clone."));
      setSubmitting(false);
    }
    releaseToastHold();
  };

  return (
    <Dialog
      open
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        if (eventDetails.reason === "escape-key" && (browsing || eventDetails.event.repeat)) {
          eventDetails.cancel();
          if (browsing) closeFolderPicker();
          return;
        }
        close();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Add to another machine</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Clone <Var>{project?.repositoryIdentity?.displayName ?? project?.title}</Var> and
                bring the local files git does not track.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <span className="flex min-w-0 items-center gap-1.5 font-medium text-sm">
                  <EnvironmentMachineIcon
                    kind={resolveEnvironmentMachineKind(source?.serverConfig ?? null)}
                    className="size-3.5 shrink-0"
                  />
                  <span className="truncate">{source?.label ?? gt("This machine")}</span>
                </span>
                <span className="flex min-w-0 font-mono text-muted-foreground text-xs">
                  <MiddleTruncate value={project?.workspaceRoot ?? ""} />
                </span>
              </div>
              <div className="flex w-28 flex-col items-center gap-0.5 text-muted-foreground text-xs">
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- git command name */}
                <span>git clone</span>
                <span className="flex w-full items-center">
                  <span className="h-px flex-1 bg-border" />
                  <ArrowRightIcon className="-ms-1 size-3.5" aria-hidden />
                </span>
                <span>
                  {selectedFiles.size === 0
                    ? gt("no files")
                    : gt("{count, plural, one {+ {count} file} other {+ {count} files}}", {
                        count: selectedFiles.size,
                      })}
                </span>
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                {targets.length > 1 ? (
                  <Select
                    value={target?.environmentId ?? null}
                    onValueChange={(value) => {
                      if (value) {
                        setTargetId(value);
                        setBrowseTargetId(null);
                      }
                    }}
                    items={targets.map((t) => ({ value: t.environmentId, label: t.label }))}
                  >
                    <SelectTrigger size="sm" aria-label={gt("Machine to add the project to")}>
                      {target ? (
                        <EnvironmentMachineIcon kind={target.machine} className="size-3.5" />
                      ) : null}
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {targets.map((t) => (
                        <SelectItem key={t.environmentId} value={t.environmentId}>
                          <span className="inline-flex items-center gap-1.5">
                            <EnvironmentMachineIcon kind={t.machine} className="size-3" />
                            {t.label}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : (
                  <span className="flex min-w-0 items-center gap-1.5 font-medium text-sm">
                    {target ? (
                      <EnvironmentMachineIcon kind={target.machine} className="size-3.5 shrink-0" />
                    ) : null}
                    <span className="truncate">{target?.label ?? gt("No machine available")}</span>
                  </span>
                )}
                <span className="flex min-w-0 font-mono text-muted-foreground text-xs">
                  <MiddleTruncate value={destinationPath} />
                </span>
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Clone over</T>
              </Label>
              {sshUrl && httpsUrl ? (
                <ToggleGroup
                  aria-label={gt("Clone protocol")}
                  value={protocol ? [protocol] : []}
                  onValueChange={(next) => {
                    const value = next[0];
                    if (value === "ssh" || value === "https") setProtocol(value);
                  }}
                >
                  <Toggle value="ssh">SSH</Toggle>
                  <Toggle value="https">HTTPS</Toggle>
                </ToggleGroup>
              ) : null}
              <span className="truncate font-mono text-muted-foreground text-xs">{remoteUrl}</span>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-path`}>
                {target
                  ? gt("Folder on {machine}", { machine: target.label })
                  : gt("Folder on the other machine")}
              </Label>
              <div className="flex gap-2">
                <Input
                  id={`${id}-path`}
                  value={destinationPath}
                  onChange={(event) =>
                    setDestinationPath(resolvePastedPath(destinationPath, event.target.value))
                  }
                  disabled={!target || submitting}
                  spellCheck={false}
                  autoComplete="off"
                />
                {target ? (
                  <Button
                    ref={browseButton}
                    type="button"
                    variant="outline"
                    disabled={submitting}
                    aria-expanded={browsing}
                    aria-controls={browsing ? `${id}-picker` : undefined}
                    onClick={() => setBrowseTargetId(browsing ? null : target.environmentId)}
                  >
                    <FolderOpenIcon />
                    <T>Browse</T>
                  </Button>
                ) : null}
              </div>
              {browsing ? (
                <CloneFolderPicker
                  key={target.environmentId}
                  id={`${id}-picker`}
                  environmentId={target.environmentId}
                  platform={platform}
                  destinationPath={destinationPath}
                  onClose={closeFolderPicker}
                  onChoose={(pickedPath) => {
                    setDestinationPath(
                      getCloneDestinationForPickedFolder({
                        pickedPath,
                        cloneDirectoryName: getCloneDirectoryLeafName(sourceUrl, ghqCloneLayout),
                        caseSensitive: !isWindowsPlatform(platform),
                      }),
                    );
                    closeFolderPicker();
                  }}
                />
              ) : null}
            </div>

            {canListFiles ? (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <Label className="flex-1">
                    <T>Copy ignored files</T>
                  </Label>
                  {copyable.length > 0 ? (
                    <>
                      <span className="text-muted-foreground text-xs">
                        {gt("{selected} of {total}", {
                          selected: selectedFiles.size,
                          total: allIgnoredFiles.data?.files.length ?? 0,
                        })}
                        {selectedBytes > 0 ? ` · ${formatBytes(selectedBytes)}` : ""}
                      </span>
                      <Button type="button" variant="ghost" size="xs" onClick={toggleShownFiles}>
                        {allCopyableSelected
                          ? gt("None", { $context: "select no files" })
                          : gt("All", { $context: "select all files" })}
                      </Button>
                    </>
                  ) : null}
                </div>
                {canSearchFiles && (allIgnoredFiles.data?.truncated || fileQuery.length > 0) ? (
                  // Native search inputs clear on Escape even during IME composition.
                  <Input
                    size="sm"
                    type="text"
                    role="searchbox"
                    enterKeyHint="search"
                    aria-label={gt("Search ignored files")}
                    placeholder={gt("Search ignored files")}
                    value={fileQuery}
                    maxLength={256}
                    onChange={(event) => setFileQuery(event.target.value)}
                    onKeyDown={(event) => {
                      // Enter would otherwise submit the clone.
                      if (event.key === "Enter") event.preventDefault();
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Escape" && (fileQuery || event.repeat)) {
                        event.preventDefault();
                        event.stopPropagation();
                        setFileQuery("");
                      }
                    }}
                    spellCheck={false}
                    autoComplete="off"
                  />
                ) : null}
                {ignoredFiles.error ? (
                  <p className="text-destructive-foreground text-xs">{ignoredFiles.error}</p>
                ) : files.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    {!ignoredFiles.isSuccess
                      ? gt("Finding ignored files…")
                      : searching
                        ? gt("No ignored files match.")
                        : gt("No ignored files to copy.")}
                  </p>
                ) : (
                  <div className="max-h-52 overflow-y-auto rounded-md border">
                    {files.map((file) => (
                      <IgnoredFileRow
                        key={file.path}
                        file={file}
                        checked={selectedFiles.has(file.path)}
                        disabled={atSelectionLimit && !selectedFiles.has(file.path)}
                        onCheckedChange={(checked) => toggleFile(file, checked)}
                      />
                    ))}
                  </div>
                )}
                {ignoredFiles.data?.truncated ? (
                  <p className="text-muted-foreground text-xs">
                    {canSearchFiles
                      ? gt(
                          "{count, plural, one {Showing the first {count} files. Search to find the rest.} other {Showing the first {count} files. Search to find the rest.}}",
                          {
                            count: files.length,
                          },
                        )
                      : gt(
                          "{count, plural, one {Showing the first {count} files.} other {Showing the first {count} files.}}",
                          { count: files.length },
                        )}
                  </p>
                ) : null}
                <p className="text-muted-foreground text-xs">
                  <T>
                    Files are copied after the clone finishes. Folders git ignores whole, like
                    node_modules, are left out.
                  </T>
                </p>
              </div>
            ) : null}

            {error ? <p className="text-destructive-foreground text-sm">{error}</p> : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={unavailable || submitting || browsing}>
              {submitting
                ? gt("Starting…")
                : target
                  ? gt("Clone to {machine}", { machine: target.label })
                  : gt("Clone to machine")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function CloneFolderPicker(props: {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly platform: string;
  readonly destinationPath: string;
  readonly onClose: () => void;
  readonly onChoose: (directory: string) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState(() => {
    const path = props.destinationPath.trim();
    const directory = getBrowseParentPath(path) ?? (isAbsolutePath(path) ? path : "~/");
    return isExplicitRelativeProjectPath(directory) ? "~/" : ensureBrowseDirectoryPath(directory);
  });
  const access = useFilesystemReadAccess(props.environmentId);
  const browsePath = getFilesystemBrowsePath(query, props.platform, access.canReadFiles);
  const listing = useEnvironmentQuery(
    browsePath.isBrowsing &&
      browsePath.directoryPath &&
      !isExplicitRelativeProjectPath(browsePath.directoryPath)
      ? filesystemEnvironment.browse({
          environmentId: props.environmentId,
          input: { partialPath: browsePath.directoryPath },
        })
      : null,
  );
  const directory = listing.data?.parentPath ?? null;
  const parent = directory && getBrowseParentPath(directory);
  const { visibleEntries, exactEntry } = filterFilesystemBrowseEntries(
    listing.data?.entries ?? [],
    browsePath.filterQuery,
  );
  const selected = browsePath.filterQuery ? exactEntry?.fullPath : directory;
  const error = access.error ?? listing.error;
  const pending = access.isPending || listing.isPending;

  return (
    <section
      id={props.id}
      aria-label={gt("Choose clone location")}
      className="flex flex-col gap-2 rounded-md border p-3"
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${props.id}-path`}>
          <T>Folder path</T>
        </Label>
        <Input
          id={`${props.id}-path`}
          font="mono"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          disabled={!access.canReadFiles}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <div className="flex max-h-40 min-h-16 flex-col overflow-y-auto">
        {parent ? (
          <FolderBrowseRow label={gt("Parent folder")} onClick={() => setQuery(parent)} />
        ) : null}
        {visibleEntries.slice(0, FOLDER_LIST_LIMIT).map((entry) => (
          <FolderBrowseRow
            key={entry.fullPath}
            label={entry.name}
            onClick={() => setQuery(ensureBrowseDirectoryPath(entry.fullPath))}
          />
        ))}
        {error ? (
          <p role="alert" className="text-destructive-foreground text-sm">
            {error}
          </p>
        ) : pending ? (
          <p role="status" className="text-muted-foreground text-sm">
            <T>Loading folders…</T>
          </p>
        ) : !access.canReadFiles ? (
          <p className="text-muted-foreground text-sm">
            {gt("This connection cannot browse host folders.")}
          </p>
        ) : visibleEntries.length > FOLDER_LIST_LIMIT ? (
          <p className="text-muted-foreground text-sm">
            <T>
              <Var>{visibleEntries.length - FOLDER_LIST_LIMIT}</Var> more. Keep typing to narrow the
              list.
            </T>
          </p>
        ) : directory && visibleEntries.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            <T>No folders found.</T>
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" size="sm" variant="outline" onClick={props.onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!selected || !!error || pending}
          onClick={() => selected && props.onChoose(selected)}
        >
          <T>Set clone location</T>
        </Button>
      </div>
    </section>
  );
}

function FolderBrowseRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={onClick}
    >
      <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{label}</span>
    </button>
  );
}

/**
 * A project can be rooted below its repository's top folder. The clone lands
 * at the top, so copied files keep the same path below it.
 */
function projectSubdirectory(repositoryRoot: string | undefined, workspaceRoot: string) {
  if (!repositoryRoot) return "";
  const prefix = repositoryRoot.replace(/[\\/]+$/, "");
  const rest = workspaceRoot.slice(prefix.length);
  return workspaceRoot.startsWith(prefix) && /^[\\/]/.test(rest)
    ? rest.slice(1).replaceAll("\\", "/")
    : "";
}

function defaultSelection(
  files: readonly ProjectIgnoredFile[],
): ReadonlyMap<string, ProjectIgnoredFile> {
  return new Map(
    files
      .filter(
        (file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES && isDefaultCopiedFile(file.path),
      )
      .map((file) => [file.path, file]),
  );
}

function IgnoredFileRow({
  file,
  checked,
  disabled,
  onCheckedChange,
}: {
  file: ProjectIgnoredFile;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const gt = useGT();
  const tooLarge = file.byteLength > COPYABLE_FILE_MAX_BYTES;
  return (
    <label className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-sm not-last:border-b has-disabled:cursor-not-allowed has-disabled:opacity-64">
      <Checkbox
        checked={checked}
        disabled={tooLarge || disabled}
        onCheckedChange={onCheckedChange}
      />
      <span className="min-w-0 flex-1 truncate font-mono text-xs">{file.path}</span>
      <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
        {tooLarge ? gt("Over 1 MB") : formatBytes(file.byteLength)}
      </span>
    </label>
  );
}
