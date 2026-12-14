// @effect-diagnostics nodeBuiltinImport:off -- lstat proves no managed component is a link.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * Proves a native runtime entry is at its literal path below the canonical profile: every
 * component exists with the expected type and none is a link. A link could point at another
 * child's transcript or another session's database under the same profile. `absent` means a
 * component does not exist yet; anything else that fails the proof is `foreign`.
 */
export async function antigravityManagedPathState(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<
  | { readonly _tag: "managed"; readonly path: string; readonly info: NodeFS.Stats }
  | { readonly _tag: "absent" }
  | { readonly _tag: "foreign" }
> {
  let current = profileRoot;
  let info: NodeFS.Stats | undefined;
  for (const [index, segment] of segments.entries()) {
    current = NodePath.join(current, segment);
    const stat = await NodeFSP.lstat(current).then(
      (value) => ({ value }),
      (cause: unknown) => ({ missing: (cause as NodeJS.ErrnoException)?.code === "ENOENT" }),
    );
    if (!("value" in stat)) return stat.missing ? { _tag: "absent" } : { _tag: "foreign" };
    info = stat.value;
    const expectFile = kind === "file" && index === segments.length - 1;
    if (info.isSymbolicLink() || (expectFile ? !info.isFile() : !info.isDirectory())) {
      return { _tag: "foreign" };
    }
  }
  if (info === undefined) return { _tag: "foreign" };
  return (await NodeFSP.realpath(current).catch(() => undefined)) === current
    ? { _tag: "managed", path: current, info }
    : { _tag: "foreign" };
}

export async function antigravityManagedPath(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  const state = await antigravityManagedPathState(profileRoot, segments, kind);
  return state._tag === "managed" ? state : undefined;
}

export const antigravityProfileRoot = (profileDirectory: string) =>
  NodeFSP.realpath(profileDirectory).catch(() => undefined);
