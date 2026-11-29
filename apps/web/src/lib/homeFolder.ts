import { isHomeProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";

/** Each connected environment's Home folder, for every environment that advertises one. */
export type HomeWorkspaceRoots = ReadonlyMap<EnvironmentId, string>;

/** Home's folder belongs to Home alone, in whichever environment it lives. */
export function isHomeFolderProject(
  project: { readonly environmentId: EnvironmentId; readonly workspaceRoot: string },
  homeWorkspaceRoots: HomeWorkspaceRoots,
): boolean {
  return isHomeProject(project, homeWorkspaceRoots.get(project.environmentId));
}
