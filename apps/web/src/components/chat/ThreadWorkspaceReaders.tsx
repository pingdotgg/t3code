import type { ComponentProps, ReactNode } from "react";

import {
  type ThreadWorkspace,
  useThreadFilesMutationId,
  useThreadWorkspaceRevision,
  useWorkspaceMutationId,
} from "../../hooks/useWorkspaceRevision";
import { FilePreviewDialogHost } from "../files/FilePreviewDialog";
import { WorkspaceMutationIdContext } from "./ChatMarkdownMedia";
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";

// Each finished tool changes the workspace mutation id. These read it themselves, so the change
// renders the reader and not the chat view around it.

export function ThreadWorkspaceMutationIdProvider(props: {
  readonly workspace: ThreadWorkspace;
  readonly children: ReactNode;
}) {
  const { detailRef } = props.workspace;
  const mutationId = useWorkspaceMutationId(detailRef);
  return (
    <WorkspaceMutationIdContext value={{ threadId: detailRef?.threadId ?? null, mutationId }}>
      {props.children}
    </WorkspaceMutationIdContext>
  );
}

export function ThreadRightPanelSurfaceContent(
  props: Omit<
    ComponentProps<typeof RightPanelSurfaceContent>,
    "workspaceMutationId" | "workspaceRevision"
  > & { readonly workspace: ThreadWorkspace; readonly filesHead: string | null },
) {
  const { workspace, filesHead, ...rest } = props;
  return (
    <RightPanelSurfaceContent
      {...rest}
      workspaceMutationId={useThreadFilesMutationId(workspace.detailRef, filesHead)}
      workspaceRevision={useThreadWorkspaceRevision(workspace)}
    />
  );
}

export function ThreadDetailsPanelHost(
  props: Omit<ComponentProps<typeof ThreadDetailsPanel>, "workspaceMutationId"> & {
    readonly workspace: ThreadWorkspace;
  },
) {
  const { workspace, ...rest } = props;
  return (
    <ThreadDetailsPanel {...rest} workspaceMutationId={useThreadWorkspaceRevision(workspace)} />
  );
}

export function ThreadFilePreviewDialogHost(
  props: Omit<ComponentProps<typeof FilePreviewDialogHost>, "workspaceMutationId"> & {
    readonly workspace: ThreadWorkspace;
    readonly filesHead: string | null;
  },
) {
  const { workspace, filesHead, ...rest } = props;
  return (
    <FilePreviewDialogHost
      {...rest}
      workspaceMutationId={useThreadFilesMutationId(workspace.detailRef, filesHead)}
    />
  );
}
