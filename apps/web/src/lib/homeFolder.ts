import { isHomeProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";

export type HomeWorkspaceRoots = ReadonlyMap<EnvironmentId, string>;

export function isHomeFolderProject(
  project: { readonly environmentId: EnvironmentId; readonly workspaceRoot: string },
  homeWorkspaceRoots: HomeWorkspaceRoots,
): boolean {
  return isHomeProject(project, homeWorkspaceRoots.get(project.environmentId));
}
