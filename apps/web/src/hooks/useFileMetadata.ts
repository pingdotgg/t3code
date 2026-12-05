import { useAtomValue } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  FILESYSTEM_METADATA_PATH_MAX_LENGTH,
  type EnvironmentId,
  type FilesystemEntryMetadata,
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
import { AsyncResult, Atom } from "effect/reactivity";

import { useEnvironmentScope } from "../state/session";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQueryData } from "../state/query";

export type FileMetadataFields = "all" | "icon" | "kind";

const EMPTY_METADATA_ATOM = Atom.make<FilesystemEntryMetadata | null>(null).pipe(
  Atom.withLabel("web-file-metadata:empty"),
);

type MetadataQueryAtom = Atom.Atom<
  AsyncResult.AsyncResult<FilesystemEntryMetadata | null, unknown>
>;

const kindMetadataAtoms = new WeakMap<
  MetadataQueryAtom,
  Atom.Atom<FilesystemEntryMetadata | null>
>();
const iconMetadataAtoms = new WeakMap<
  MetadataQueryAtom,
  Atom.Atom<FilesystemEntryMetadata | null>
>();

function sameDirectoryKind(
  left: FilesystemEntryMetadata | null,
  right: FilesystemEntryMetadata | null,
): boolean {
  return (left?.kind === "directory") === (right?.kind === "directory");
}

function sameIconMetadata(
  left: FilesystemEntryMetadata | null,
  right: FilesystemEntryMetadata | null,
): boolean {
  return (
    (left?.kind === "directory") === (right?.kind === "directory") &&
    left?.mimeType === right?.mimeType
  );
}

function projectedMetadataAtom(
  query: MetadataQueryAtom,
  cache: WeakMap<MetadataQueryAtom, Atom.Atom<FilesystemEntryMetadata | null>>,
  equals: (left: FilesystemEntryMetadata | null, right: FilesystemEntryMetadata | null) => boolean,
): Atom.Atom<FilesystemEntryMetadata | null> {
  let atom = cache.get(query);
  if (atom === undefined) {
    atom = Atom.map(query, (result): FilesystemEntryMetadata | null =>
      AsyncResult.getOrElse(result, () => null),
    ).pipe(Atom.withEquality(equals));
    cache.set(query, atom);
  }
  return atom;
}

export function getFileMetadataQueryAtom(
  environmentId: EnvironmentId,
  path: string,
  cwd?: string,
  _threadRef?: ScopedThreadRef | null,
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
          input: { path: targetPath },
        })
      : null
  );
}

export function useFileMetadata(
  environmentId: EnvironmentId | null | undefined,
  path: string,
  cwd?: string,
  fields: FileMetadataFields = "all",
): FilesystemEntryMetadata | null {
  const canRead = useEnvironmentScope(environmentId ?? null, AuthFilesystemReadScope);
  const query =
    environmentId && canRead
      ? getFileMetadataQueryAtom(environmentId, path, cwd, null, true)
      : null;
  // Projecting only the fields a chip renders keeps normal file links from re-rendering when
  // stat results settle with the default file kind and no icon-changing MIME type.
  const projected =
    query === null
      ? EMPTY_METADATA_ATOM
      : fields === "kind"
        ? projectedMetadataAtom(query, kindMetadataAtoms, sameDirectoryKind)
        : fields === "icon"
          ? projectedMetadataAtom(query, iconMetadataAtoms, sameIconMetadata)
          : null;
  const allData = useEnvironmentQueryData(fields === "all" ? query : null);
  const projectedData = useAtomValue(projected ?? EMPTY_METADATA_ATOM);
  return fields === "all" ? allData : projectedData;
}
