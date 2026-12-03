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
import { useContext } from "react";

import { useEnvironmentScope } from "../state/session";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQueryData } from "../state/query";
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
  // The data alone: a message can hold dozens of file links, and each one rendered three
  // times per metadata refetch on the result's `timestamp` and `waiting` flag.
  return useEnvironmentQueryData(
    environmentId && canRead
      ? getFileMetadataQueryAtom(environmentId, path, cwd, threadRef, true)
      : null,
  );
}
