export interface ThreadFolders {
  readonly worktreePath: string | null;
  readonly workingDirectory?: string | undefined;
}

/**
 * The folder a thread's agent, terminals and relative paths start in, as the server decided it.
 * Git reads `worktreePath` instead: the root of the checkout this folder can sit inside.
 */
export const threadWorkingDirectory = <ProjectRoot extends string | null | undefined>(
  thread: ThreadFolders | null | undefined,
  projectRoot: ProjectRoot,
): string | ProjectRoot => thread?.workingDirectory ?? thread?.worktreePath ?? projectRoot;
