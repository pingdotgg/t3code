import type { GitWorkingTreeFile } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  FolderIcon,
  FolderTreeIcon,
  ListIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react";
import { clipboardNavigator } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { gitFileStatusMeta, resolveFolderCheckState, type FileTreeNode } from "./fileTreeModel";

export interface LocalFileContextState {
  readonly file: GitWorkingTreeFile;
  readonly x: number;
  readonly y: number;
}

export function CheckboxFileSection(props: {
  readonly id: string;
  readonly title: string;
  readonly files: readonly GitWorkingTreeFile[];
  readonly treeNodes: readonly FileTreeNode<GitWorkingTreeFile>[];
  readonly groupByDir: boolean;
  readonly collapsedDirs: ReadonlySet<string>;
  readonly onToggleCollapse: (id: string) => void;
  readonly selectedSet: ReadonlySet<string>;
  readonly onTogglePaths: (paths: readonly string[], checked: boolean) => void;
  readonly activePath: string | null;
  readonly onSelectFile: (path: string) => void;
  readonly onPopOutFile: (path: string) => void;
  readonly onContextMenu: (file: GitWorkingTreeFile, x: number, y: number) => void;
}) {
  const collapsed = props.collapsedDirs.has(props.id);
  const sectionPaths = props.files.map((item) => item.path);
  const state = resolveFolderCheckState(sectionPaths, props.selectedSet);

  return (
    <section className="mb-1">
      <div className="flex items-center gap-1.5 px-2 py-1">
        <Checkbox
          checked={state === "checked"}
          indeterminate={state === "indeterminate"}
          disabled={sectionPaths.length === 0}
          onCheckedChange={() => props.onTogglePaths(sectionPaths, state !== "checked")}
        />
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => props.onToggleCollapse(props.id)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left font-semibold text-foreground"
        >
          {collapsed ? (
            <ChevronRightIcon size={12} aria-hidden />
          ) : (
            <ChevronDownIcon size={12} aria-hidden />
          )}
          <span className="truncate">{props.title}</span>
        </button>
      </div>

      {!collapsed
        ? props.groupByDir
          ? props.treeNodes.map((node) => (
              <CheckboxTreeNodeRow key={node.id} {...props} node={node} depth={1} />
            ))
          : props.files.map((file) => (
              <CheckboxLeafFileRow
                key={file.path}
                file={file}
                displayName={file.path}
                indentPx={22}
                checked={props.selectedSet.has(file.path)}
                onToggle={(checked) => props.onTogglePaths([file.path], checked)}
                selected={props.activePath === file.path}
                onSelectFile={props.onSelectFile}
                onPopOutFile={props.onPopOutFile}
                onContextMenu={props.onContextMenu}
              />
            ))
        : null}
    </section>
  );
}

function CheckboxTreeNodeRow(props: {
  readonly node: FileTreeNode<GitWorkingTreeFile>;
  readonly depth: number;
  readonly collapsedDirs: ReadonlySet<string>;
  readonly onToggleCollapse: (id: string) => void;
  readonly selectedSet: ReadonlySet<string>;
  readonly onTogglePaths: (paths: readonly string[], checked: boolean) => void;
  readonly activePath: string | null;
  readonly onSelectFile: (path: string) => void;
  readonly onPopOutFile: (path: string) => void;
  readonly onContextMenu: (file: GitWorkingTreeFile, x: number, y: number) => void;
}) {
  const { node, depth } = props;
  const indentPx = depth * 14 + 10;

  if (node.kind === "folder") {
    const collapsed = props.collapsedDirs.has(node.id);
    const state = resolveFolderCheckState(node.filePaths, props.selectedSet);
    return (
      <div>
        <div
          style={{ paddingInlineStart: `${indentPx}px` }}
          className="flex items-center gap-1.5 pe-2 py-0.5 hover:bg-accent/60"
        >
          <Checkbox
            checked={state === "checked"}
            indeterminate={state === "indeterminate"}
            onCheckedChange={() => props.onTogglePaths(node.filePaths, state !== "checked")}
          />
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => props.onToggleCollapse(node.id)}
            className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5 text-left text-muted-foreground hover:text-foreground"
          >
            {collapsed ? (
              <ChevronRightIcon size={12} aria-hidden />
            ) : (
              <ChevronDownIcon size={12} aria-hidden />
            )}
            <FolderIcon size={12} className="shrink-0" aria-hidden />
            <span dir="ltr" className="truncate">
              {node.label}
            </span>
          </button>
        </div>
        {!collapsed
          ? node.children.map((child) => (
              <CheckboxTreeNodeRow key={child.id} {...props} node={child} depth={depth + 1} />
            ))
          : null}
      </div>
    );
  }

  return (
    <CheckboxLeafFileRow
      file={node.file}
      displayName={node.name}
      indentPx={indentPx}
      checked={props.selectedSet.has(node.file.path)}
      onToggle={(checked) => props.onTogglePaths([node.file.path], checked)}
      selected={props.activePath === node.file.path}
      onSelectFile={props.onSelectFile}
      onPopOutFile={props.onPopOutFile}
      onContextMenu={props.onContextMenu}
    />
  );
}

function CheckboxLeafFileRow(props: {
  readonly file: GitWorkingTreeFile;
  readonly displayName: string;
  readonly indentPx: number;
  readonly checked: boolean;
  readonly onToggle: (checked: boolean) => void;
  readonly selected: boolean;
  readonly onSelectFile: (path: string) => void;
  readonly onPopOutFile: (path: string) => void;
  readonly onContextMenu: (file: GitWorkingTreeFile, x: number, y: number) => void;
}) {
  const meta = gitFileStatusMeta(props.file.status);
  return (
    <div
      style={{ paddingInlineStart: `${props.indentPx}px` }}
      onContextMenu={(event) => {
        event.preventDefault();
        props.onSelectFile(props.file.path);
        props.onContextMenu(props.file, event.clientX, event.clientY);
      }}
      className="flex items-center gap-1.5 pe-2 hover:bg-accent has-[button[aria-pressed=true]]:bg-accent"
    >
      <Checkbox checked={props.checked} onCheckedChange={(val) => props.onToggle(Boolean(val))} />
      <button
        type="button"
        aria-pressed={props.selected}
        onClick={() => props.onSelectFile(props.file.path)}
        onDoubleClick={() => props.onPopOutFile(props.file.path)}
        className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className={cn("w-4 shrink-0 font-mono text-2xs font-semibold", meta.className)}>
          {meta.code}
        </span>
        <span dir="ltr" className="min-w-0 flex-1 truncate">
          {props.file.oldPath ? (
            <span className="text-muted-foreground">{`${props.file.oldPath} → `}</span>
          ) : null}
          <span className="text-foreground">{props.displayName}</span>
        </span>
      </button>
    </div>
  );
}

export function RollbackConfirmDialog(props: {
  readonly paths: readonly string[] | null;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  return (
    <Dialog
      open={props.paths !== null}
      onOpenChange={(open) => {
        if (!open && !props.pending) props.onClose();
      }}
    >
      {props.paths ? (
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt("Rollback / Discard Changes?")}</DialogTitle>
            <DialogDescription>
              {gt(
                "Discard uncommitted modifications in {count} selected files? Untracked files in the selection will be deleted permanently.",
                { count: props.paths.length },
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>
              {gt("Cancel")}
            </DialogClose>
            <Button
              variant="destructive"
              size="sm"
              disabled={props.pending}
              onClick={props.onConfirm}
            >
              {gt("Rollback")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

export function LocalFileContextMenu(props: {
  readonly state: LocalFileContextState | null;
  readonly canMutate: boolean;
  readonly onClose: () => void;
  readonly onSelectFile: (path: string) => void;
  readonly onPopOutFile: (path: string) => void;
  readonly onRequestRollback: (path: string) => void;
}) {
  const gt = useGT();
  const { state } = props;
  const anchor = state
    ? {
        getBoundingClientRect: () =>
          DOMRect.fromRect({ x: state.x, y: state.y, width: 0, height: 0 }),
      }
    : undefined;

  return (
    <Menu
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      {state ? (
        <MenuPopup anchor={anchor} align="start">
          <MenuItem onClick={() => props.onSelectFile(state.file.path)}>
            <MenuItemLabel>{gt("Show Diff")}</MenuItemLabel>
          </MenuItem>
          <MenuItem onClick={() => props.onPopOutFile(state.file.path)}>
            <MenuItemLabel>{gt("Open in Separate Window")}</MenuItemLabel>
          </MenuItem>
          <MenuItem
            onClick={() => {
              void clipboardNavigator().clipboard?.writeText(state.file.path);
              toastManager.add({ type: "success", title: gt("Copied relative path") });
            }}
          >
            <MenuItemLabel>{gt("Copy Relative Path")}</MenuItemLabel>
          </MenuItem>
          {props.canMutate ? (
            <>
              <MenuSeparator />
              <MenuItem onClick={() => props.onRequestRollback(state.file.path)}>
                <MenuItemLabel>{gt("Rollback / Discard Changes…")}</MenuItemLabel>
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      ) : null}
    </Menu>
  );
}

export function LocalChangesToolbar(props: {
  readonly groupByDir: boolean;
  readonly onToggleGroupByDir: () => void;
  readonly onExpandAll: () => void;
  readonly onCollapseAll: () => void;
  readonly canMutate: boolean;
  readonly selectedCount: number;
  readonly stashCount: number;
  readonly onRollback: () => void;
  readonly onOpenStash: (mode: "save" | "list") => void;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b px-2 py-1.5 text-xs">
      <div className="flex items-center gap-0.5">
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Refresh")}
              onClick={props.onRefresh}
            />
          }
          label={gt("Refresh")}
        >
          <RefreshCwIcon aria-hidden />
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant={props.groupByDir ? "secondary" : "ghost"}
              aria-label={props.groupByDir ? gt("Group by Directory") : gt("Flat List")}
              aria-pressed={props.groupByDir}
              onClick={props.onToggleGroupByDir}
            />
          }
          label={props.groupByDir ? gt("Switch to Flat List") : gt("Group by Directory")}
        >
          {props.groupByDir ? <FolderTreeIcon aria-hidden /> : <ListIcon aria-hidden />}
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Expand All")}
              onClick={props.onExpandAll}
            />
          }
          label={gt("Expand All")}
        >
          <ChevronsUpDownIcon aria-hidden />
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Collapse All")}
              onClick={props.onCollapseAll}
            />
          }
          label={gt("Collapse All")}
        >
          <ChevronsDownUpIcon aria-hidden />
        </SharedTooltipTrigger>
      </div>

      <div className="flex items-center gap-0.5">
        {props.canMutate ? (
          <>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Rollback / Discard Changes…")}
                  disabled={props.selectedCount === 0}
                  onClick={props.onRollback}
                />
              }
              label={gt("Rollback / Discard Changes…")}
            >
              <RotateCcwIcon aria-hidden />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Stash Changes…")}
                  onClick={() => props.onOpenStash("save")}
                />
              }
              label={gt("Stash Changes…")}
            >
              <ArchiveIcon aria-hidden />
            </SharedTooltipTrigger>
          </>
        ) : null}
        <SharedTooltipTrigger
          render={
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt("Unstash Changes…")}
              onClick={() => props.onOpenStash("list")}
            />
          }
          label={gt("Unstash Changes…")}
        >
          <ArchiveRestoreIcon aria-hidden />
          {props.stashCount > 0 ? <span>{props.stashCount}</span> : null}
        </SharedTooltipTrigger>
      </div>
    </div>
  );
}
