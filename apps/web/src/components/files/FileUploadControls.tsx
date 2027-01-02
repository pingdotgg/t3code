import {
  formatWorkspaceUploadBytes,
  type WorkspaceUploadBatchSnapshot,
  type WorkspaceUploadConflictPrompt,
  type WorkspaceUploadConflictResolution,
} from "@t3tools/client-runtime/state/workspace-uploads";
import { T, useGT, useMessages, Var } from "gt-react";
import { FileUpIcon, FolderInputIcon, FolderUpIcon, UploadIcon, XIcon } from "lucide-react";
import { type Ref, useState } from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export function WorkspaceUploadToolbarMenu(props: {
  readonly onUploadFiles: () => void;
  readonly onUploadFolder: () => void;
  readonly onUploadToFolder?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Upload to workspace")}
              />
            }
          />
        }
        label={gt("Upload", { $context: "verb, uploads files to the workspace" })}
      >
        <UploadIcon className="size-3.5" />
      </SharedTooltipTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={props.onUploadFiles}>
          <FileUpIcon />
          <MenuItemLabel>
            <T>Upload files…</T>
          </MenuItemLabel>
        </MenuItem>
        <MenuItem onClick={props.onUploadFolder}>
          <FolderUpIcon />
          <MenuItemLabel>
            <T>Upload folder…</T>
          </MenuItemLabel>
        </MenuItem>
        {props.onUploadToFolder ? (
          <MenuItem onClick={props.onUploadToFolder}>
            <FolderInputIcon />
            <MenuItemLabel>
              <T>Upload to folder…</T>
            </MenuItemLabel>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

export function WorkspaceUploadDropBanner(props: {
  readonly targetDirectory: string;
  readonly confirmOnDrop?: boolean;
}) {
  const gt = useGT();
  return (
    <div
      role="status"
      className="shrink-0 border-b border-primary/30 bg-primary/10 px-2.5 py-1 text-xs font-medium text-foreground"
    >
      {props.confirmOnDrop
        ? props.targetDirectory
          ? gt("Drop to choose upload folder (default: {folder})", {
              folder: props.targetDirectory,
            })
          : gt("Drop to choose upload folder")
        : props.targetDirectory
          ? gt("Drop to upload into {folder}", { folder: props.targetDirectory })
          : gt("Drop to upload into workspace root")}
    </div>
  );
}

const FOLDER_INPUT_ATTRIBUTES = {
  webkitdirectory: "",
  directory: "",
} as Record<string, string>;

export function WorkspaceUploadInput({
  ref,
  directory = false,
  onFilesPicked,
}: {
  readonly ref: Ref<HTMLInputElement>;
  readonly directory?: boolean;
  readonly onFilesPicked: (files: ReadonlyArray<File>) => void;
}) {
  return (
    <input
      ref={ref}
      type="file"
      multiple
      tabIndex={-1}
      aria-hidden="true"
      data-upload-input={directory ? "folder" : "files"}
      className="sr-only"
      {...(directory ? FOLDER_INPUT_ATTRIBUTES : {})}
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        if (files.length > 0) onFilesPicked(files);
      }}
    />
  );
}

export function WorkspaceUploadProgressBanner(props: {
  readonly batch: WorkspaceUploadBatchSnapshot<File>;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { batch } = props;
  const isActive = batch.status === "uploading" || batch.status === "conflict";
  if (batch.status === "completed" && batch.failedFiles === 0) {
    return null;
  }
  const percent = Math.round(batch.progressFraction * 100);
  const uploadedLabel = formatWorkspaceUploadBytes(batch.uploadedBytes, messages);
  const totalLabel = formatWorkspaceUploadBytes(batch.totalBytes, messages);

  return (
    <div
      role="status"
      data-upload-progress-banner={batch.status}
      className="flex flex-col gap-1.5 border-b border-border/60 bg-muted/30 px-2.5 py-2 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate font-medium text-foreground">
          {isActive
            ? gt("Uploading {completed}/{total} files ({uploaded} / {totalSize})", {
                completed: batch.completedFiles,
                total: batch.totalFiles,
                uploaded: uploadedLabel,
                totalSize: totalLabel,
              })
            : batch.status === "cancelled"
              ? gt("Upload cancelled ({completed}/{total} completed)", {
                  completed: batch.completedFiles,
                  total: batch.totalFiles,
                })
              : gt("{failed} of {total} uploads failed", {
                  failed: batch.failedFiles,
                  total: batch.totalFiles,
                })}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {isActive ? (
            <Button type="button" size="xs" variant="ghost" onClick={props.onCancel}>
              <T>Cancel</T>
            </Button>
          ) : (
            <>
              {batch.failedFiles > 0 ? (
                <Button type="button" size="xs" variant="outline" onClick={props.onRetry}>
                  <T>Retry</T>
                </Button>
              ) : null}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Dismiss upload status")}
                onClick={props.onDismiss}
              >
                <XIcon className="size-3.5" />
              </Button>
            </>
          )}
        </div>
      </div>
      {isActive ? (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="h-1 w-full overflow-hidden rounded-full bg-border/60"
        >
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-150"
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : batch.firstError ? (
        <p className="truncate text-destructive">{batch.firstError}</p>
      ) : null}
    </div>
  );
}

function ConflictDialogFields(props: {
  readonly conflict: WorkspaceUploadConflictPrompt;
  readonly onResolve: (resolution: WorkspaceUploadConflictResolution) => void;
}) {
  const [applyToAll, setApplyToAll] = useState(false);

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>File already exists</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            <code className="break-all font-mono text-foreground">
              <Var>{props.conflict.relativePath}</Var>
            </code>{" "}
            already exists in this workspace. Choose how to handle it.
          </T>
        </DialogDescription>
      </DialogHeader>
      {props.conflict.canApplyToAll ? (
        <DialogPanel scrollFade={false}>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              checked={applyToAll}
              onCheckedChange={(checked) => setApplyToAll(checked === true)}
            />
            <span>
              <T>Apply to all remaining conflicts</T>
            </span>
          </label>
        </DialogPanel>
      ) : null}
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          onClick={() => props.onResolve({ choice: "cancel", applyToAll: false })}
        >
          <T>Cancel</T>
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => props.onResolve({ choice: "skip", applyToAll })}
        >
          <T>Skip</T>
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => props.onResolve({ choice: "rename", applyToAll })}
        >
          <T>Keep both</T>
        </Button>
        <DialogAction
          type="button"
          onClick={() => props.onResolve({ choice: "overwrite", applyToAll })}
        >
          <T>Overwrite</T>
        </DialogAction>
      </DialogFooter>
    </>
  );
}

export function WorkspaceUploadConflictDialog(props: {
  readonly conflict: WorkspaceUploadConflictPrompt | null;
  readonly onResolve: (resolution: WorkspaceUploadConflictResolution) => void;
}) {
  return (
    <Dialog
      open={props.conflict !== null}
      onOpenChange={(open) => {
        if (!open && props.conflict !== null) {
          props.onResolve({ choice: "cancel", applyToAll: false });
        }
      }}
    >
      <DialogPopup showCloseButton={false}>
        {props.conflict !== null ? (
          <ConflictDialogFields
            key={props.conflict.itemId}
            conflict={props.conflict}
            onResolve={props.onResolve}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
