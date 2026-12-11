import type { EnvironmentId, ProjectId, ScopedProjectRef, Space } from "@t3tools/contracts";

/** Adding a project takes it out of any other space, so each project has one set of space defaults. */
export function setSpaceProjectMembership(
  spaces: ReadonlyArray<Space>,
  spaceId: string,
  projectId: ProjectId,
  member: boolean,
): ReadonlyArray<Space> {
  return spaces.map((space) => {
    const others = space.projectIds.filter((id) => id !== projectId);
    return {
      ...space,
      projectIds: member && space.id === spaceId ? [...others, projectId] : others,
    };
  });
}

export function updateSpace(
  spaces: ReadonlyArray<Space>,
  spaceId: string,
  patch: Partial<Omit<Space, "id">>,
): ReadonlyArray<Space> {
  return spaces.map((space) => (space.id === spaceId ? { ...space, ...patch } : space));
}

/** Project groups holding any of the space's projects on the environment that stores the space. */
export function spaceProjectGroupKeys(
  space: Pick<Space, "projectIds">,
  environmentId: EnvironmentId | null,
  groups: ReadonlyArray<{
    readonly projectKey: string;
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  }>,
): ReadonlyArray<string> {
  return groups
    .filter((group) =>
      group.memberProjectRefs.some(
        (ref) => ref.environmentId === environmentId && space.projectIds.includes(ref.projectId),
      ),
    )
    .map((group) => group.projectKey);
}
