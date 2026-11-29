import { isHomeProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";

/** Every Home folder of each connected environment that advertises any. */
export type HomeFolders = ReadonlyMap<EnvironmentId, ReadonlyArray<string>>;

/** A Home's folder belongs to that Home alone, in whichever environment it lives. */
export function isHomeFolderProject(
  project: { readonly environmentId: EnvironmentId; readonly workspaceRoot: string },
  homeFolders: HomeFolders,
): boolean {
  return isHomeProject(project, homeFolders.get(project.environmentId) ?? []);
}
