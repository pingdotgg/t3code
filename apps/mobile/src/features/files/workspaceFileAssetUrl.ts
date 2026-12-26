import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { workspaceAssetResource } from "@t3tools/client-runtime/workspace-asset-resource";
import { useMemo } from "react";

import { useImageAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import {
  isAbsolutePath,
  isAudioPreviewFile,
  isVideoPreviewFile,
  resolveWorkspaceFilePath,
} from "./filePath";

export function useWorkspaceFileAssetUrlState(props: {
  readonly cwd: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly relativePath: string | null;
  readonly threadId: ThreadId | null;
  readonly draftCwd?: string | null;
}) {
  const absolutePath =
    props.cwd !== null && props.relativePath !== null
      ? resolveWorkspaceFilePath(props.cwd, props.relativePath)
      : null;

  const relativePath = props.relativePath;
  const draftCwd = props.draftCwd ?? null;
  const resource = useMemo<AssetResource | null>(() => {
    const workspaceRoot = props.threadId === null ? draftCwd : props.cwd;
    if (absolutePath === null || relativePath === null || workspaceRoot === null) return null;
    return workspaceAssetResource({
      kind:
        isVideoPreviewFile(absolutePath) ||
        isAudioPreviewFile(absolutePath) ||
        isAbsolutePath(relativePath)
          ? "media-file"
          : "workspace-file",
      threadId: props.threadId,
      workspaceRoot,
      absolutePath,
    });
  }, [absolutePath, relativePath, props.threadId, props.cwd, draftCwd]);
  // An open file stays on screen through a dropped connection.
  const state = useImageAssetUrlState(props.environmentId, resource);
  const refresh = useRefreshAssetUrl(props.environmentId, resource);
  return { ...state, resource, refresh };
}
