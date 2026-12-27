import type {
  GitHistoryMutationAction,
  GitHistoryMutationResult,
  GitHistoryWorkingTree,
  GitWorkingTreeFile,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import { BranchActionDialogs, type GitDialogRequest } from "./BranchActionDialogs";
import {
  CheckboxFileSection,
  LocalChangesToolbar,
  LocalFileContextMenu,
  RollbackConfirmDialog,
  type LocalFileContextState,
} from "./CheckboxFileTree";
import { CommitComposerPane } from "./CommitComposerPane";
import {
  buildChangedFileTree,
  collectAllFolderIds,
  toggleSelectedPaths,
  type FileTreeNode,
} from "./fileTreeModel";
import { GitDiffViewer } from "./GitDiffViewer";
import { HistoryNotice, usePopOutDiffShortcut } from "./HistoryControls";
import { ResizableSplit } from "./ResizableSplit";
import { StashDialog, type StashModalMode } from "./StashDialog";
import { openGitHistoryWindow, type HistoryTarget } from "./windows";

interface LocalChangesTabProps {
  readonly target: HistoryTarget;
  readonly workingTree: GitHistoryWorkingTree | null;
  readonly workingTreePending: boolean;
  readonly workingTreeError: string | null;
  readonly canMutate: boolean;
  readonly mutationPending: boolean;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
  readonly onRefresh: () => void;
  readonly requestedInspectPath: string | null;
  readonly onClearInspectPath: () => void;
}

export function LocalChangesTab(props: LocalChangesTabProps) {
  const gt = useGT();
  const [groupByDir, setGroupByDir] = useState(true);
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(
    () => new Set(["section:unversioned"]),
  );
  const [uncheckedTracked, setUncheckedTracked] = useState<ReadonlySet<string>>(() => new Set());
  const [checkedUnversioned, setCheckedUnversioned] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [activePath, setActivePath] = useState<string | null>(null);
  const [stashMode, setStashMode] = useState<StashModalMode>(null);
  const [rollbackPaths, setRollbackPaths] = useState<readonly string[] | null>(null);
  const [dialogRequest, setDialogRequest] = useState<GitDialogRequest | null>(null);
  const [contextMenu, setContextMenu] = useState<LocalFileContextState | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const changes = props.workingTree?.changes ?? [];
  const unversioned = props.workingTree?.unversioned ?? [];
  const allFiles = [...changes, ...unversioned];

  const selectedSet = new Set<string>();
  for (const item of changes) {
    if (!uncheckedTracked.has(item.path)) selectedSet.add(item.path);
  }
  for (const item of unversioned) {
    if (checkedUnversioned.has(item.path)) selectedSet.add(item.path);
  }
  const selectedPathsList = [...selectedSet];

  const selectFile = (filePath: string) => {
    if (props.requestedInspectPath !== null) props.onClearInspectPath();
    setActivePath(filePath);
  };

  const resolvedPath =
    props.requestedInspectPath && allFiles.some((f) => f.path === props.requestedInspectPath)
      ? props.requestedInspectPath
      : activePath && allFiles.some((f) => f.path === activePath)
        ? activePath
        : (allFiles[0]?.path ?? null);

  const popOutDiff = (filePath: string) => {
    openGitHistoryWindow(props.target, {
      compare: {
        files: allFiles,
        path: filePath,
        workingTree: true,
        titleLabel: gt("Local Changes"),
        truncated: props.workingTree?.truncated,
      },
      path: filePath,
    });
  };

  usePopOutDiffShortcut(rootRef, resolvedPath, popOutDiff);

  return (
    <div ref={rootRef} className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
      <LocalChangesSplitPanes
        {...props}
        changes={changes}
        unversioned={unversioned}
        allFiles={allFiles}
        groupByDir={groupByDir}
        setGroupByDir={setGroupByDir}
        collapsedDirs={collapsedDirs}
        setCollapsedDirs={setCollapsedDirs}
        selectedSet={selectedSet}
        selectedPathsList={selectedPathsList}
        onApplySelectedSet={(next) => {
          setUncheckedTracked(new Set(changes.filter((c) => !next.has(c.path)).map((c) => c.path)));
          setCheckedUnversioned(
            new Set(unversioned.filter((u) => next.has(u.path)).map((u) => u.path)),
          );
        }}
        onClearCommittedUnversioned={(committed) => {
          setCheckedUnversioned((prev) => {
            const next = new Set(prev);
            for (const p of committed) next.delete(p);
            return next;
          });
        }}
        resolvedPath={resolvedPath}
        onSelectFile={selectFile}
        popOutDiff={popOutDiff}
        setStashMode={setStashMode}
        setRollbackPaths={setRollbackPaths}
        setDialogRequest={setDialogRequest}
        setContextMenu={setContextMenu}
      />

      <StashDialog
        mode={stashMode}
        onClose={() => setStashMode(null)}
        target={props.target}
        stashes={props.workingTree?.stashes ?? []}
        canMutate={props.canMutate}
        pending={props.mutationPending}
        runMutation={props.runMutation}
      />
      <RollbackConfirmDialog
        paths={rollbackPaths}
        pending={props.mutationPending}
        onClose={() => setRollbackPaths(null)}
        onConfirm={() => {
          if (!rollbackPaths) return;
          void props.runMutation({ kind: "rollback", paths: rollbackPaths }).then((res) => {
            if (res?.status === "ok") setRollbackPaths(null);
          });
        }}
      />
      <LocalFileContextMenu
        state={contextMenu}
        canMutate={props.canMutate}
        onClose={() => setContextMenu(null)}
        onSelectFile={selectFile}
        onPopOutFile={popOutDiff}
        onRequestRollback={(filePath) => setRollbackPaths([filePath])}
      />
      <BranchActionDialogs
        request={dialogRequest}
        pending={props.mutationPending}
        onClose={() => setDialogRequest(null)}
        onRequestChange={setDialogRequest}
        runMutation={props.runMutation}
      />
    </div>
  );
}

interface LocalChangesSplitPanesProps extends LocalChangesTabProps {
  readonly changes: readonly GitWorkingTreeFile[];
  readonly unversioned: readonly GitWorkingTreeFile[];
  readonly allFiles: readonly GitWorkingTreeFile[];
  readonly groupByDir: boolean;
  readonly setGroupByDir: (fn: (prev: boolean) => boolean) => void;
  readonly collapsedDirs: ReadonlySet<string>;
  readonly setCollapsedDirs: (
    next: ReadonlySet<string> | ((prev: ReadonlySet<string>) => ReadonlySet<string>),
  ) => void;
  readonly selectedSet: ReadonlySet<string>;
  readonly selectedPathsList: readonly string[];
  readonly onApplySelectedSet: (next: ReadonlySet<string>) => void;
  readonly onClearCommittedUnversioned: (committed: readonly string[]) => void;
  readonly resolvedPath: string | null;
  readonly onSelectFile: (path: string) => void;
  readonly popOutDiff: (path: string) => void;
  readonly setStashMode: (mode: StashModalMode) => void;
  readonly setRollbackPaths: (paths: readonly string[] | null) => void;
  readonly setDialogRequest: (req: GitDialogRequest | null) => void;
  readonly setContextMenu: (state: LocalFileContextState | null) => void;
}

function LocalChangesSplitPanes(props: LocalChangesSplitPanesProps) {
  const gt = useGT();
  const changesTree = buildChangedFileTree(props.changes);
  const unversionedTree = buildChangedFileTree(props.unversioned);
  const activeFileMeta = props.allFiles.find((item) => item.path === props.resolvedPath);
  const toggleCollapse = (id: string) => {
    props.setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <ResizableSplit
      storageKey="t3code:git-local:left-right-ratio"
      direction="horizontal"
      defaultRatio={0.34}
      minRatio={0.22}
      maxRatio={0.62}
      dividerLabel={gt("Resize local changes list and working-tree diff")}
      first={
        <ResizableSplit
          storageKey="t3code:git-local:tree-composer-ratio"
          direction="vertical"
          defaultRatio={0.62}
          minRatio={0.28}
          maxRatio={0.82}
          dividerLabel={gt("Resize changed files tree and commit composer")}
          first={
            <div className="flex h-full min-h-0 w-full flex-col border-e bg-background">
              <LocalChangesToolbar
                groupByDir={props.groupByDir}
                onToggleGroupByDir={() => props.setGroupByDir((p) => !p)}
                onExpandAll={() => props.setCollapsedDirs(new Set())}
                onCollapseAll={() =>
                  props.setCollapsedDirs(
                    new Set([
                      "section:changes",
                      "section:unversioned",
                      ...collectAllFolderIds(changesTree),
                      ...collectAllFolderIds(unversionedTree),
                    ]),
                  )
                }
                canMutate={props.canMutate}
                selectedCount={props.selectedPathsList.length}
                stashCount={props.workingTree?.stashes.length ?? 0}
                onRollback={() => {
                  if (props.selectedPathsList.length > 0) {
                    props.setRollbackPaths(props.selectedPathsList);
                  }
                }}
                onOpenStash={(mode) => props.setStashMode(mode)}
                onRefresh={props.onRefresh}
              />
              <LocalChangesFileTreeBody
                {...props}
                changesTree={changesTree}
                unversionedTree={unversionedTree}
                onToggleCollapse={toggleCollapse}
              />
            </div>
          }
          second={
            <div className="flex h-full min-h-0 w-full border-e">
              <CommitComposerPane
                target={props.target}
                selectedFilePaths={props.selectedPathsList}
                headMessage={props.workingTree?.headMessage ?? null}
                canMutate={props.canMutate}
                mutationPending={props.mutationPending}
                runMutation={props.runMutation}
                onCommittedPaths={props.onClearCommittedUnversioned}
                onOpenDialog={props.setDialogRequest}
              />
            </div>
          }
        />
      }
      second={
        <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
          {props.resolvedPath ? (
            <GitDiffViewer
              key={`wt:${props.resolvedPath}`}
              source={{
                target: props.target,
                path: props.resolvedPath,
                oldPath: activeFileMeta?.oldPath ?? null,
                status: activeFileMeta?.status,
                workingTree: true,
              }}
              files={props.allFiles}
              truncatedFiles={Boolean(props.workingTree?.truncated)}
              onSelectFile={props.onSelectFile}
              onPopOut={() => props.popOutDiff(props.resolvedPath!)}
            />
          ) : (
            <HistoryNotice
              message={gt("Select a modified file to inspect its working-tree diff.")}
            />
          )}
        </div>
      }
    />
  );
}

function LocalChangesFileTreeBody(
  props: LocalChangesSplitPanesProps & {
    readonly changesTree: readonly FileTreeNode<GitWorkingTreeFile>[];
    readonly unversionedTree: readonly FileTreeNode<GitWorkingTreeFile>[];
    readonly onToggleCollapse: (id: string) => void;
  },
) {
  const gt = useGT();
  return (
    <div className="min-h-0 flex-1 overflow-auto py-1 text-xs">
      {props.workingTreeError ? (
        <HistoryNotice message={props.workingTreeError} retry={props.onRefresh} />
      ) : props.workingTreePending && !props.workingTree ? (
        <HistoryNotice message={gt("Loading local changes…")} />
      ) : props.allFiles.length === 0 ? (
        <HistoryNotice message={gt("Working tree is clean. No uncommitted changes.")} />
      ) : (
        <>
          <CheckboxFileSection
            id="section:changes"
            title={gt("Changes ({count})", { count: props.changes.length })}
            files={props.changes}
            treeNodes={props.changesTree}
            groupByDir={props.groupByDir}
            collapsedDirs={props.collapsedDirs}
            onToggleCollapse={props.onToggleCollapse}
            selectedSet={props.selectedSet}
            onTogglePaths={(paths, checked) =>
              props.onApplySelectedSet(toggleSelectedPaths(props.selectedSet, paths, checked))
            }
            activePath={props.resolvedPath}
            onSelectFile={props.onSelectFile}
            onPopOutFile={props.popOutDiff}
            onContextMenu={(file, x, y) => props.setContextMenu({ file, x, y })}
          />
          {props.unversioned.length > 0 ? (
            <CheckboxFileSection
              id="section:unversioned"
              title={gt("Unversioned Files ({count})", { count: props.unversioned.length })}
              files={props.unversioned}
              treeNodes={props.unversionedTree}
              groupByDir={props.groupByDir}
              collapsedDirs={props.collapsedDirs}
              onToggleCollapse={props.onToggleCollapse}
              selectedSet={props.selectedSet}
              onTogglePaths={(paths, checked) =>
                props.onApplySelectedSet(toggleSelectedPaths(props.selectedSet, paths, checked))
              }
              activePath={props.resolvedPath}
              onSelectFile={props.onSelectFile}
              onPopOutFile={props.popOutDiff}
              onContextMenu={(file, x, y) => props.setContextMenu({ file, x, y })}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
