import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMemo, useState } from "react";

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
    if (absolutePath === null || relativePath === null) return null;
    if (props.threadId !== null) {
      return {
        _tag:
          isVideoPreviewFile(absolutePath) ||
          isAudioPreviewFile(absolutePath) ||
          isAbsolutePath(relativePath)
            ? "media-file"
            : "workspace-file",
        threadId: props.threadId,
        path: absolutePath,
      };
    }
    if (draftCwd === null) return null;
    return { _tag: "draft-workspace-file", cwd: draftCwd, path: relativePath };
  }, [absolutePath, relativePath, props.threadId, draftCwd]);
  // An open file stays on screen through a dropped connection.
  const state = useImageAssetUrlState(props.environmentId, resource);
  const refresh = useRefreshAssetUrl(props.environmentId, resource);
  return { ...state, resource, refresh };
}

/**
 * Counts the reloads of an open preview. A refresh counts once its new URL arrives, so one
 * requested offline keeps the open file until the connection is back.
 */
export function usePreviewRevision(preview: {
  readonly url: string | null;
  readonly refresh: () => Promise<string | null>;
}) {
  const [revision, setRevision] = useState(0);
  const [refreshingUrl, setRefreshingUrl] = useState<string | null>(null);
  const reload = () => setRevision((current) => current + 1);
  if (refreshingUrl !== null && preview.url !== null && preview.url !== refreshingUrl) {
    setRefreshingUrl(null);
    reload();
  }
  return {
    revision,
    reload,
    refresh: async () => {
      if (preview.url === null) reload();
      else setRefreshingUrl(preview.url);
      await preview.refresh();
    },
  };
}
