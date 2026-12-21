import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

type HostFileResource = Extract<
  AssetResource,
  { readonly _tag: "media-file" | "draft-workspace-file" }
>;

/** The same relative path names a different file in another thread's worktree or draft cwd. */
export function hostFileImageDimensionsKey(
  environmentId: EnvironmentId,
  resource: HostFileResource,
): string {
  return JSON.stringify([
    environmentId,
    resource._tag,
    resource._tag === "draft-workspace-file" ? resource.cwd : resource.threadId,
    resource.path,
  ]);
}
