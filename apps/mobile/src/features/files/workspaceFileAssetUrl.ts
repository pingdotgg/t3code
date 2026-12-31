import { useAtomValue } from "@effect/atom-react";
import {
  resolveWorkspaceAssetPreview,
  type ShownWorkspaceAssetPreview,
} from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import * as Atom from "effect/reactivity/Atom";
import { useMemo, useState } from "react";

import { useAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import { environmentThreadDetails } from "../../state/threads";
import { isAbsolutePath, resolveWorkspaceFilePath } from "./filePath";

const NO_WORKSPACE_MUTATION_ATOM = Atom.make<string | null>(null);
let nextFileOpenRevision = 0;

function allocateFileOpenRevision(): number {
  nextFileOpenRevision += 1;
  return nextFileOpenRevision;
}

export function useWorkspaceFileAssetUrlState(props: {
  readonly cwd: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly relativePath: string | null;
  readonly threadId: ThreadId | null;
  readonly draftCwd?: string | null;
  readonly refreshRevision?: number;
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
        // HTML needs sibling subresources under workspace-file; other previews use media-file for fileRevision.
        _tag:
          filePreviewKind({ name: relativePath }) === "html" && !isAbsolutePath(relativePath)
            ? "workspace-file"
            : "media-file",
        threadId: props.threadId,
        path: absolutePath,
      };
    }
    if (draftCwd === null) return null;
    return { _tag: "draft-workspace-file", cwd: draftCwd, path: relativePath };
  }, [absolutePath, relativePath, props.threadId, draftCwd]);
  const workspaceMutationId = useAtomValue(
    props.environmentId !== null && props.threadId !== null
      ? environmentThreadDetails.workspaceMutationIdAtom({
          environmentId: props.environmentId,
          threadId: props.threadId,
        })
      : NO_WORKSPACE_MUTATION_ATOM,
  );
  const resourceKey =
    props.environmentId !== null && resource !== null
      ? JSON.stringify([props.environmentId, resource])
      : null;
  const [openRevision] = useState(allocateFileOpenRevision);
  const [pathVisit, setPathVisit] = useState<{
    readonly key: string | null;
    readonly visit: number;
  }>({ key: resourceKey, visit: 0 });
  const visit = pathVisit.key === resourceKey ? pathVisit.visit : pathVisit.visit + 1;
  if (pathVisit.key !== resourceKey) {
    setPathVisit({ key: resourceKey, visit });
  }
  const refreshRevision = props.refreshRevision ?? 0;
  const requestRevision =
    resourceKey === null
      ? undefined
      : `${workspaceMutationId ?? ""}:open:${openRevision}:${visit}:${refreshRevision}`;

  // Keep the revisioned URL through disconnects below. Reusing an earlier grant here
  // would make a pending refresh look settled before the host answers.
  const state = useAssetUrlState(props.environmentId, resource, requestRevision);
  const refresh = useRefreshAssetUrl(props.environmentId, resource);
  const [shown, setShown] = useState<ShownWorkspaceAssetPreview | null>(null);
  const waiting = state.waiting === true;
  const refused = state._tag === "Failure" && !waiting && state.reason !== "disconnected";
  const resolved = resolveWorkspaceAssetPreview({
    shown,
    key: resourceKey,
    state,
    waiting,
    refused,
    requestRevision: requestRevision ?? null,
    refreshRevision,
  });
  if (resolved.shown !== shown) setShown(resolved.shown);

  if (resourceKey === null) {
    return { ...state, contentKey: null, resource, refresh };
  }
  if (resolved.url !== null) {
    const base =
      state._tag === "Success"
        ? state
        : { _tag: "Success" as const, expiresAt: resolved.expiresAt ?? 0 };
    return { ...base, url: resolved.url, contentKey: resolved.contentKey, resource, refresh };
  }
  if (state._tag === "Failure" && !waiting) {
    return { ...state, contentKey: null, resource, refresh };
  }
  return { _tag: "Loading" as const, contentKey: null, resource, refresh };
}
