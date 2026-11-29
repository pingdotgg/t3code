const BOT_PROJECT_PREFIX = "project:bot:";

/** Bot sessions run in synthetic `project:bot:*` projects that belong to the Bots tab, not Chats. */
export function isBotProjectId(projectId: string | null | undefined): boolean {
  return projectId != null && String(projectId).startsWith(BOT_PROJECT_PREFIX);
}

export function excludeBotThreads<T extends { readonly projectId: string | null }>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return threads.some((thread) => isBotProjectId(thread.projectId))
    ? threads.filter((thread) => !isBotProjectId(thread.projectId))
    : threads;
}

export function excludeBotProjects<T extends { readonly id: string }>(
  projects: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return projects.some((project) => isBotProjectId(project.id))
    ? projects.filter((project) => !isBotProjectId(project.id))
    : projects;
}
