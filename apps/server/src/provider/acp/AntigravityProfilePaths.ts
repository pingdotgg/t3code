// oxlint-disable effecttsgo/node-builtin-import -- lstat proves no managed component is a link.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * Proves a native runtime entry is at its literal path below the canonical profile: every
 * component exists with the expected type and none is a link. A link could point at another
 * child's transcript or another session's database under the same profile.
 */
export async function antigravityManagedPath(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  const path = NodePath.join(profileRoot, ...segments);
  // Asked for together: a roster scan checks thousands of these, and each wait is a round trip.
  const [realPath, ...infos] = await Promise.all([
    NodeFSP.realpath(path).catch(() => undefined),
    ...segments.map((_, index) =>
      NodeFSP.lstat(NodePath.join(profileRoot, ...segments.slice(0, index + 1))).catch(
        () => undefined,
      ),
    ),
  ]);
  const info = infos.pop();
  // `lstat` reports a link as neither a file nor a directory.
  const expected = kind === "file" ? info?.isFile() : info?.isDirectory();
  return info !== undefined &&
    expected &&
    realPath === path &&
    infos.every((parent) => parent?.isDirectory())
    ? { path, info }
    : undefined;
}

export const antigravityProfileRoot = (profileDirectory: string) =>
  NodeFSP.realpath(profileDirectory).catch(() => undefined);
