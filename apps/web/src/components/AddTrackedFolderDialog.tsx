import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { projectPathWhitespaceMessage } from "@t3tools/client-runtime/operations/projects";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
  isTrackedFolderLimitReached,
} from "@t3tools/client-runtime/state/projects";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import { Plural, T, useGT, useMessages, Var } from "gt-react";
import { FolderIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import {
  checkProjectAccess,
  checkProjectConnection,
  reportProjectFailure,
} from "../hooks/useProjectGroupUpdate";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  addTrackedFolderDialogAtom,
  closeAddTrackedFolderDialog,
  selectAddTrackedFolderCheckout,
  type AddTrackedFolderDialogRequest,
} from "../state/addTrackedFolder";
import { useProjects } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { textDirection } from "../textDirection";
import { getEnvironmentBrowsePlatform } from "./CommandPalette.logic";
import { DialogWindow } from "./DialogWindow";
import { resolveTrackedFolderInput } from "./settings/trackedFolders.logic";
import { Button } from "./ui/button";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { stackedThreadToast, toastManager } from "./ui/toast";

const BROWSE_SUGGESTION_LIMIT = 100;

export function AddTrackedFolderDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly platform: string;
  readonly canBrowse: boolean;
  readonly busy: boolean;
  readonly checkoutSelector?: ReactNode;
  readonly onAdd: (folder: ProjectTrackedFolder) => Promise<void>;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup>
        <AddTrackedFolderDialogForm
          key={`${props.environmentId}:${props.workspaceRoot}`}
          environmentId={props.environmentId}
          workspaceRoot={props.workspaceRoot}
          platform={props.platform}
          canBrowse={props.canBrowse}
          busy={props.busy}
          checkoutSelector={props.checkoutSelector}
          onAdd={props.onAdd}
          onClose={props.onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

function AddTrackedFolderDialogForm(props: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly platform: string;
  readonly canBrowse: boolean;
  readonly busy: boolean;
  readonly checkoutSelector?: ReactNode;
  readonly onAdd: (folder: ProjectTrackedFolder) => Promise<void>;
  readonly onClose: () => void;
}) {
  const inputId = useId();
  // `props.busy` is also true while the folder list refreshes, which must not lock the path field.
  const [submitting, setSubmitting] = useState(false);
  const busy = submitting || props.busy;
  const m = useMessages();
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
  const resolved = resolveTrackedFolderInput({
    query,
    listedDirectoryPath: browseQuery.data?.parentPath ?? null,
    exactEntryPath: exactEntry?.fullPath ?? null,
    platform: props.platform,
    workspaceRoot: props.workspaceRoot,
  });
  const endsInWhitespace = resolved === "ends-in-whitespace";
  const folder = endsInWhitespace ? null : resolved;
  const parentPath = browsePath.canBrowseUp ? browsePath.parentPath : null;
  const hiddenCount = Math.max(0, visibleEntries.length - BROWSE_SUGGESTION_LIMIT);
  const rowClassName =
    "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (!folder || busy) return;
        setSubmitting(true);
        void props.onAdd(folder).finally(() => setSubmitting(false));
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Add folder</T>
        </DialogTitle>
        <DialogDescription>
          <T>Track a repository or folder anywhere on this project's machine.</T>
        </DialogDescription>
        {props.checkoutSelector}
        <div className="flex flex-col gap-2 pt-1">
          <Label htmlFor={inputId}>
            <T>Folder path</T>
          </Label>
          <Input
            id={inputId}
            font="mono"
            autoComplete="off"
            spellCheck={false}
            placeholder="/path/to/repository"
            value={query}
            readOnly={submitting}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </div>
      </DialogHeader>
      <DialogPanel>
        <div className="-mx-2 flex min-h-40 flex-col">
          {parentPath !== null ? (
            <button
              type="button"
              disabled={submitting}
              className={rowClassName}
              onClick={() => setQuery(parentPath)}
            >
              <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              ..
            </button>
          ) : null}
          {visibleEntries.slice(0, BROWSE_SUGGESTION_LIMIT).map((entry) => (
            <button
              key={entry.fullPath}
              disabled={submitting}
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
            </button>
          ))}
          {endsInWhitespace ? (
            <p role="alert" className="px-2 py-1.5 text-sm text-muted-foreground">
              {m(projectPathWhitespaceMessage)}
            </p>
          ) : browseQuery.error ? (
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
                <Var>{hiddenCount}</Var>{" "}
                <Plural n={hiddenCount} one="more">
                  more
                </Plural>
                . Keep typing to narrow the list.
              </T>
            </p>
          ) : !props.canBrowse ? (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">
              <T>This connection cannot browse folders. Enter an absolute path.</T>
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={props.onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" disabled={folder === null || busy}>
          <T>Add folder</T>
        </Button>
      </DialogFooter>
    </form>
  );
}

export function AddTrackedFolderDialogHost() {
  const request = useAtomValue(addTrackedFolderDialogAtom);
  if (request === null) return null;
  const close = () => closeAddTrackedFolderDialog(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <AddTrackedFolderDialogController request={request} onClose={close} />
    </DialogWindow>
  );
}

function AddTrackedFolderDialogController(props: {
  readonly request: AddTrackedFolderDialogRequest;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const checkoutSelectId = useId();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const targetRefs = props.request.memberProjectRefs ?? [props.request.projectRef];
  const checkouts = targetRefs.flatMap((ref) => {
    const project = projects.find(
      (candidate) =>
        candidate.environmentId === ref.environmentId && candidate.id === ref.projectId,
    );
    return project && !project.isScratch ? [project] : [];
  });
  const selectedKey = scopedProjectKey(props.request.projectRef);
  const activeProject =
    checkouts.find(
      (project) =>
        scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === selectedKey,
    ) ?? null;
  const environmentId = activeProject?.environmentId ?? props.request.projectRef.environmentId;
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const canEdit = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const access = useFilesystemReadAccess(environmentId);
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const [isSaving, setIsSaving] = useState(false);

  if (!activeProject) return null;

  const isConnected = environment?.connection.phase === "connected";
  const atLimit = isTrackedFolderLimitReached(activeProject.trackedFolders);
  const environmentLabelById = new Map(
    environments.map((entry) => [entry.environmentId, entry.label] as const),
  );
  const activeKey = scopedProjectKey(
    scopeProjectRef(activeProject.environmentId, activeProject.id),
  );

  const renderCheckoutLabel = (project: (typeof checkouts)[number]) => {
    const envLabel = environmentLabelById.get(project.environmentId) ?? gt`Environment`;
    return (
      <>
        <bdi>{envLabel}</bdi>
        {": "}
        <span dir="ltr">{project.workspaceRoot}</span>
      </>
    );
  };

  const handleAdd = async (folder: ProjectTrackedFolder) => {
    const member = {
      environmentId: activeProject.environmentId,
      id: activeProject.id,
      environmentLabel: environment?.label ?? null,
    };
    if (checkProjectAccess([member], gt`Failed to add folder`, m)) return;
    if (checkProjectConnection([member], gt`Failed to add folder`, m)) return;
    setIsSaving(true);
    const result = await updateProject({
      environmentId: activeProject.environmentId,
      input: {
        projectId: activeProject.id,
        trackFolders: [{ path: folder.path, name: folder.name }],
      },
    });
    setIsSaving(false);
    if (result._tag === "Failure") {
      reportProjectFailure(gt`Failed to add folder`, result, m);
      return;
    }
    appAtomRegistry.refresh(
      filesystemEnvironment.listFolders({
        environmentId: activeProject.environmentId,
        input: { projectId: activeProject.id },
      }),
    );
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Folder added`,
        description: folder.name,
      }),
    );
    props.onClose();
  };

  const checkoutSelector =
    checkouts.length > 1 ? (
      <div className="flex flex-col gap-2 pt-1">
        <Label htmlFor={checkoutSelectId}>
          <T context="noun, a local copy of a project repository">Checkout</T>
        </Label>
        <Select
          value={activeKey}
          disabled={isSaving}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            const nextProject = checkouts.find(
              (project) =>
                scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === value,
            );
            if (nextProject) {
              selectAddTrackedFolderCheckout(
                props.request,
                scopeProjectRef(nextProject.environmentId, nextProject.id),
              );
            }
          }}
        >
          <SelectTrigger id={checkoutSelectId} size="sm">
            <SelectValue>{renderCheckoutLabel(activeProject)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start">
            {checkouts.map((project) => {
              const key = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
              return (
                <SelectItem key={key} value={key}>
                  {renderCheckoutLabel(project)}
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
      </div>
    ) : undefined;

  return (
    <AddTrackedFolderDialog
      environmentId={activeProject.environmentId}
      workspaceRoot={activeProject.workspaceRoot}
      platform={getEnvironmentBrowsePlatform(environment?.serverConfig?.environment.platform.os)}
      canBrowse={access.canReadFiles}
      busy={isSaving || !canEdit || !isConnected || atLimit}
      checkoutSelector={checkoutSelector}
      onAdd={handleAdd}
      onClose={props.onClose}
    />
  );
}
