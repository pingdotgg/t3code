import { projectEntryPath } from "@t3tools/client-runtime/project-entry-path";
import type { WorkspaceUploadSettledSummary } from "@t3tools/client-runtime/state/workspace-uploads";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { makeFixedTargetUploadDropHandlers, parentDirectoryOfFilePath } from "./fileTreeUploadDrop";
import { WorkspaceUploadConflictDialog, WorkspaceUploadProgressBanner } from "./FileUploadControls";
import { getProjectFileQueryAtom, getUnsavedProjectFile } from "./projectFilesQueryState";
import { type WorkspaceFileUploadHandle, useWorkspaceFileUpload } from "./useWorkspaceFileUpload";
import { WorkspaceUploadDestinationDialog } from "./WorkspaceUploadDestinationDialog";

export function useFilePreviewSurfaceUpload(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly isHostFile: boolean;
  readonly relativePath: string | null;
  readonly previewPath: string | null;
  readonly onRefreshSelectedFile: () => void;
}) {
  const [previewDropActive, setPreviewDropActive] = useState(false);
  const selectedEntryPath =
    input.relativePath !== null && !input.isHostFile ? projectEntryPath(input.relativePath) : null;

  const handleBatchSettled = useStableCallback((summary: WorkspaceUploadSettledSummary) => {
    if (input.isHostFile) return;
    for (const overwrittenPath of summary.overwrittenPaths) {
      if (getUnsavedProjectFile(input.environmentId, input.cwd, overwrittenPath) !== null) {
        continue;
      }
      appAtomRegistry.refresh(
        getProjectFileQueryAtom(input.environmentId, input.cwd, overwrittenPath),
      );
      if (selectedEntryPath === overwrittenPath) input.onRefreshSelectedFile();
    }
  });

  const upload = useWorkspaceFileUpload({
    environmentId: input.environmentId,
    cwd: input.cwd,
    hostFolder: input.isHostFile,
    onBatchSettled: handleBatchSettled,
  });

  const previewDropTargetDirectory = input.previewPath
    ? parentDirectoryOfFilePath(projectEntryPath(input.previewPath))
    : input.relativePath && !input.isHostFile
      ? projectEntryPath(input.relativePath)
      : "";

  const previewDropHandlers = makeFixedTargetUploadDropHandlers({
    canUpload: upload.canWriteFiles,
    targetDirectory: previewDropTargetDirectory,
    active: previewDropActive,
    setActive: setPreviewDropActive,
    confirmDestination: true,
    onDropExtracted: upload.handleDropExtracted,
  });

  return {
    upload,
    previewDropActive,
    previewDropTargetDirectory,
    previewDropHandlers,
  };
}

export function WorkspaceUploadOverlays(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly upload: WorkspaceFileUploadHandle;
}) {
  const { upload } = props;
  return (
    <>
      {upload.batch ? (
        <WorkspaceUploadProgressBanner
          batch={upload.batch}
          onCancel={upload.cancel}
          onRetry={upload.retryFailed}
          onDismiss={upload.dismiss}
        />
      ) : null}
      <WorkspaceUploadConflictDialog
        conflict={upload.batch?.pendingConflict ?? null}
        onResolve={upload.resolveConflict}
      />
      <WorkspaceUploadDestinationDialog
        environmentId={props.environmentId}
        cwd={props.cwd}
        projectName={props.projectName}
        destination={upload.pendingDestination}
        onConfirm={upload.confirmDestination}
        onCancel={upload.cancelDestination}
      />
    </>
  );
}
