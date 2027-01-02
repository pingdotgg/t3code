import { workspaceAssetResource } from "@t3tools/client-runtime/workspace-asset-resource";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMemo, useState } from "react";

import { useImageAssetUrlState, useRefreshAssetUrl } from "../../state/assets";

export function useWorkspaceFileAssetUrlState(props: {
  readonly cwd: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly relativePath: string | null;
  readonly threadId: ThreadId | null;
  readonly draftCwd?: string | null;
}) {
  const { cwd, relativePath, threadId } = props;
  const workspaceRoot = threadId === null ? (props.draftCwd ?? null) : cwd;
  const resource = useMemo<AssetResource | null>(
    () =>
      cwd === null || workspaceRoot === null || relativePath === null
        ? null
        : workspaceAssetResource({ threadId, workspaceRoot, path: relativePath }),
    [cwd, workspaceRoot, relativePath, threadId],
  );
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
