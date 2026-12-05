type ProjectRef = { readonly environmentId: string; readonly projectId: string };

/**
 * Whether a cold start can open its new chat yet: wait for the remembered project to load, so
 * a slow connection does not drop it for the project picker.
 */
export function shouldLaunchPhoneChat(
  preferences: {
    readonly useLastProjectForNewThreads?: boolean;
    readonly lastThreadProject?: ProjectRef;
  },
  projects: ReadonlyArray<{ readonly environmentId: string; readonly id: string }>,
): boolean {
  const last = preferences.lastThreadProject;
  if (preferences.useLastProjectForNewThreads === false || !last) return true;
  return projects.some(
    (project) => project.environmentId === last.environmentId && project.id === last.projectId,
  );
}
