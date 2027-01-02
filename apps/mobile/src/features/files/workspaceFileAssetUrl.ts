import { workspaceAssetResource } from "@t3tools/client-runtime/workspace-asset-resource";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMemo } from "react";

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
