import type { WorkspaceProfile } from "@t3tools/contracts/profiles";

type Profile = Pick<WorkspaceProfile, "archived" | "id" | "projectIds">;

export function sidebarProfileScope<T extends Profile>(profiles: readonly T[], selected: string) {
  const available = profiles.filter((profile) => !profile.archived);
  const active =
    available.find((profile) => profile.id === selected) ??
    available.find((profile) => profile.id === "default");
  const id = active?.id ?? selected;
  const projects = new Set(active?.projectIds);
  // Legacy and newly created projects start in Default. Archived profiles retain ownership.
  const otherProjects = new Set(
    profiles.flatMap((profile) => (profile.id === id ? [] : profile.projectIds)),
  );
  return {
    active,
    available,
    id,
    filtered: id !== "default" || otherProjects.size > 0,
    includes: (projectId: string) =>
      !otherProjects.has(projectId) && (id === "default" || projects.has(projectId)),
  };
}
