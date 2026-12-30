import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import {
  hasTrailingPathSeparator,
  hasUnrepresentableProjectPathWhitespace,
  resolveProjectPathForDispatch,
} from "@t3tools/client-runtime/state/projects";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { fileBasename, isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";

/** Relative to the project folder when inside it, absolute otherwise. */
export function trackedFolderDisplayPath(path: string, workspaceRoot: string): string {
  const relative = workspaceRelativeFilePath(path, workspaceRoot);
  return relative === null || relative === "." ? path : relative;
}

/**
 * The folder a typed path adds. A listing resolves `~/` and names the directory exactly; without
 * one, only an absolute path is safe to send. Saving trims the path, so a folder whose name ends
 * in whitespace is reported instead of adding its sibling.
 */
export function resolveTrackedFolderInput(input: {
  readonly query: string;
  readonly listedDirectoryPath: string | null;
  readonly exactEntryPath: string | null;
  readonly platform: string;
  /** What the listing resolves a relative path against. */
  readonly workspaceRoot: string;
}): ProjectTrackedFolder | "ends-in-whitespace" | null {
  const query = input.query.trim();
  if (query.length === 0) return null;
  if (
    hasUnrepresentableProjectPathWhitespace(
      input.exactEntryPath ?? input.query.trimStart(),
      input.platform,
      input.workspaceRoot,
    )
  ) {
    return "ends-in-whitespace";
  }
  const rawPath =
    input.exactEntryPath ??
    (hasTrailingPathSeparator(query) && input.listedDirectoryPath !== null
      ? input.listedDirectoryPath
      : isAbsolutePath(query)
        ? query
        : null);
  if (rawPath === null) return null;
  const path = resolveProjectPathForDispatch(rawPath, null, input.platform);
  // `ProjectTrackedFolder.name` takes at most 128 characters.
  const basename = fileBasename(path).trimStart();
  const name = basename.slice(0, splitsSurrogatePair(basename, 128) ? 127 : 128).trimEnd();
  if (path.length === 0 || name.length === 0) return null;
  return { path, name };
}
