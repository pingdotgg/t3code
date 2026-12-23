import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { isRepositoryCheckpointScope } from "@t3tools/client-runtime/state/thread-repositories";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as Atom from "effect/reactivity/Atom";
import { createContext, useEffect, useRef, type ReactNode } from "react";

import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";

export const FileMetadataThreadContext = createContext<ScopedThreadRef | null>(null);
const EMPTY_RETENTION = Atom.make(undefined);

/** Keeps fetched metadata across virtualized message-row unmounts. */
export function FileMetadataThreadProvider(props: {
  threadRef: ScopedThreadRef | null;
  cwd: string | undefined;
  checkpoints: OrchestrationV2ThreadProjection["checkpoints"] | undefined;
  checkpointScopes: OrchestrationV2ThreadProjection["checkpointScopes"] | undefined;
  children?: ReactNode;
}) {
  const { threadRef, cwd, checkpoints, checkpointScopes, children } = props;
  useAtomValue(threadRef ? projectEnvironment.fileMetadataThread(threadRef) : EMPTY_RETENTION);
  const invalidate = useAtomCommand(projectEnvironment.invalidateFileMetadata, {
    reportFailure: false,
  });
  const previous = useRef<{
    environmentId: ScopedThreadRef["environmentId"];
    threadId: ScopedThreadRef["threadId"];
    cwd: string;
    checkpoints: OrchestrationV2ThreadProjection["checkpoints"];
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates the server file metadata cache for files whose checkpoints changed
  useEffect(() => {
    if (!threadRef || !cwd || !checkpoints) {
      previous.current = null;
      return;
    }
    const before = previous.current;
    previous.current = { ...threadRef, cwd, checkpoints };
    if (
      !before ||
      before.environmentId !== threadRef.environmentId ||
      before.threadId !== threadRef.threadId ||
      before.cwd !== cwd
    )
      return;
    const oldById = new Map(before.checkpoints.map((checkpoint) => [checkpoint.id, checkpoint]));
    // A tracked repository's files are relative to its own folder, not the thread's.
    const repositoryCwdByScope = new Map(
      checkpointScopes?.flatMap((scope) =>
        isRepositoryCheckpointScope(scope) ? [[scope.id, scope.cwd] as const] : [],
      ),
    );
    const paths = new Set<string>();
    const add = (checkpoint: OrchestrationV2ThreadProjection["checkpoints"][number]) => {
      const root = repositoryCwdByScope.get(checkpoint.scopeId) ?? cwd;
      for (const file of checkpoint.files) paths.add(resolveWorkspaceFilePath(file.path, root));
    };
    for (const checkpoint of checkpoints) {
      const old = oldById.get(checkpoint.id);
      oldById.delete(checkpoint.id);
      if (old?.files === checkpoint.files && old?.status === checkpoint.status) continue;
      add(checkpoint);
      if (old) add(old);
    }
    for (const checkpoint of oldById.values()) add(checkpoint);
    if (paths.size > 0)
      void invalidate({
        environmentId: threadRef.environmentId,
        input: { paths: [...paths], threadId: threadRef.threadId },
      });
  }, [threadRef, cwd, checkpoints, checkpointScopes, invalidate]);

  return <FileMetadataThreadContext value={threadRef}>{children}</FileMetadataThreadContext>;
}
