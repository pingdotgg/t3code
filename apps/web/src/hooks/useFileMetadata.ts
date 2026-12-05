import {
  AuthFilesystemReadScope,
  FILESYSTEM_METADATA_PATH_MAX_LENGTH,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  joinPath,
  parseFileUrlHref,
  resolvePathLinkTarget,
  splitFilePathPosition,
} from "@t3tools/shared/fileLinks";
import {
  isAbsolutePath,
  isNetworkPath,
  isWindowsAbsolutePath,
  normalizeFileMetadataPath,
} from "@t3tools/shared/path";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import type { AsyncResult } from "effect/reactivity";
import { useContext } from "react";

import { useEnvironmentScope } from "../state/session";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQueryData, useEnvironmentQuerySelector } from "../state/query";
import { FileMetadataThreadContext } from "./FileMetadataThreadProvider";

export function getFileMetadataQueryAtom(
  environmentId: EnvironmentId,
  path: string,
  cwd?: string,
  threadRef?: ScopedThreadRef | null,
  literal = false,
) {
  const uri = /^file:\/\//iu.test(path) ? parseFileUrlHref(path) : null;
  const hostPath = literal ? path : splitFilePathPosition(path).path;
  const targetPath = normalizeFileMetadataPath(
    uri
      ? safeDecodeURIComponent(uri.path)
      : hostPath.startsWith("~/") || !cwd
        ? hostPath
        : // A POSIX name may end in `:<digits>`; Windows names cannot contain `:`.
          literal && !isWindowsAbsolutePath(cwd)
          ? isAbsolutePath(hostPath)
            ? hostPath
            : joinPath(cwd, hostPath.replace(/^(?:\.\/)+/, ""), "/")
          : resolvePathLinkTarget(hostPath, cwd),
  );
  const absolute = isAbsolutePath(targetPath) || targetPath.startsWith("~/");
  return (
    // Servers stat what they are asked about, and a network path leaks the
    // Windows user's NTLM credentials to its host before any chip is clicked.
    absolute &&
      !isNetworkPath(targetPath) &&
      targetPath.length <= FILESYSTEM_METADATA_PATH_MAX_LENGTH
      ? projectEnvironment.fileMetadata({
          environmentId,
          input: {
            path: targetPath,
            ...(threadRef?.environmentId === environmentId ? { threadId: threadRef.threadId } : {}),
          },
        })
      : null
  );
}

export function useFileMetadata(
  environmentId: EnvironmentId | null | undefined,
  path: string,
  cwd?: string,
) {
  const canRead = useEnvironmentScope(environmentId ?? null, AuthFilesystemReadScope);
  const threadRef = useContext(FileMetadataThreadContext);
  // Data only: a message can hold dozens of file links, and the full result re-renders each
  // one on every refetch's `waiting` and `timestamp` change.
  return useEnvironmentQueryData(
    environmentId && canRead
      ? getFileMetadataQueryAtom(environmentId, path, cwd, threadRef, true)
      : null,
  );
}

const answeredMissing = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag === "Success" && result.value === null;

/**
 * Whether nothing vouches for a file at `path`: the server answered that none is there, or nobody
 * can be asked. A check still in flight is not an answer, so a file that exists never reads as
 * missing while its first check runs.
 */
export function useFileIsMissing(environmentId: EnvironmentId | null | undefined, path: string) {
  const canRead = useEnvironmentScope(environmentId ?? null, AuthFilesystemReadScope);
  const threadRef = useContext(FileMetadataThreadContext);
  const query =
    environmentId && canRead
      ? getFileMetadataQueryAtom(environmentId, path, undefined, threadRef, true)
      : null;
  return useEnvironmentQuerySelector(query, answeredMissing) || query === null;
}
