// oxlint-disable effecttsgo/node-builtin-import -- lstat proves no managed component is a link.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/** Sibling of `<stateDir>/providers/antigravity` holding conversation state shared across accounts. */
export const ANTIGRAVITY_SHARED_STORE_DIR_NAME = "antigravity-shared";

/** Subdirectories under `antigravity-acp` shared across Antigravity accounts for native session/resume. */
export const ANTIGRAVITY_SHARED_STORE_DIRECTORIES = [
  "conversations",
  "brain",
  "annotations",
  "media_cas",
  "implicit",
] as const;

const ANTIGRAVITY_SHARED_STORE_DIRECTORY_SET: ReadonlySet<string> = new Set(
  ANTIGRAVITY_SHARED_STORE_DIRECTORIES,
);

async function canonicalSharedStoreDirectory(
  profileRoot: string,
  subdir: string,
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  const antigravityRoot = NodePath.dirname(profileRoot);
  if (NodePath.basename(antigravityRoot) !== "antigravity") return undefined;
  const sharedRoot = NodePath.join(
    NodePath.dirname(antigravityRoot),
    ANTIGRAVITY_SHARED_STORE_DIR_NAME,
  );
  const sharedRootInfo = await NodeFSP.lstat(sharedRoot).catch(() => undefined);
  if (
    sharedRootInfo === undefined ||
    sharedRootInfo.isSymbolicLink() ||
    !sharedRootInfo.isDirectory()
  ) {
    return undefined;
  }
  const targetPath = NodePath.join(sharedRoot, subdir);
  const targetInfo = await NodeFSP.lstat(targetPath).catch(() => undefined);
  if (targetInfo === undefined || targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) {
    return undefined;
  }
  const realTarget = await NodeFSP.realpath(targetPath).catch(() => undefined);
  return realTarget === targetPath ? { path: realTarget, info: targetInfo } : undefined;
}

/**
 * Proves a native runtime entry is at its literal path below the canonical profile (or through
 * T3's managed shared store link for shared conversation directories): every other component
 * exists with the expected type and none is a link. A link could point at another child's
 * transcript or another session's database under the same profile.
 */
export async function antigravityManagedPath(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  let current = profileRoot;
  let info: NodeFS.Stats | undefined;
  for (const [index, segment] of segments.entries()) {
    current = NodePath.join(current, segment);
    info = await NodeFSP.lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (info === undefined) return undefined;
    if (
      !expectFile &&
      index === 1 &&
      segments[0] === "antigravity-acp" &&
      ANTIGRAVITY_SHARED_STORE_DIRECTORY_SET.has(segment) &&
      info.isSymbolicLink()
    ) {
      const expectedTarget = await canonicalSharedStoreDirectory(profileRoot, segment);
      const resolvedLink = await NodeFSP.realpath(current).catch(() => undefined);
      if (expectedTarget === undefined || resolvedLink !== expectedTarget.path) {
        return undefined;
      }
      current = expectedTarget.path;
      info = expectedTarget.info;
      continue;
    }
    if (info.isSymbolicLink() || (expectFile ? !info.isFile() : !info.isDirectory())) {
      return undefined;
    }
  }
  if (info === undefined) return undefined;
  return (await NodeFSP.realpath(current).catch(() => undefined)) === current
    ? { path: current, info }
    : undefined;
}

export const antigravityProfileRoot = (profileDirectory: string) =>
  NodeFSP.realpath(profileDirectory).catch(() => undefined);
