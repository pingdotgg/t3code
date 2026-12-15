import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { isBotThreadId } from "@t3tools/client-runtime/state/projects";

/** The fields of a thread shell the picker reads. */
export type PickerThread = Parameters<typeof isThreadWorking>[0] & {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly pinnedAt?: string | null | undefined;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null | undefined;
};

export interface PickerProject {
  readonly id: string;
  readonly title: string;
  /** The bots workspace: its threads belong to bots, which can't be invited to. */
  readonly bots: boolean;
}

export interface PickerSections<Thread> {
  readonly pinned: ReadonlyArray<Thread>;
  readonly working: ReadonlyArray<Thread>;
  readonly recent: ReadonlyArray<Thread>;
  readonly byProject: ReadonlyArray<{
    readonly project: PickerProject;
    readonly threads: ReadonlyArray<Thread>;
  }>;
}

const RECENT = 12;

const byUpdated = <Thread extends PickerThread>(a: Thread, b: Thread) =>
  b.updatedAt.localeCompare(a.updatedAt);

/**
 * The threads a person can invite others to, as the picker groups them: never a bot's thread or
 * one archived or deleted. A query matches the title, branch or project, and shows one flat list
 * in `recent`.
 */
export function threadPickerSections<Thread extends PickerThread>(input: {
  readonly threads: ReadonlyArray<Thread>;
  readonly projects: ReadonlyArray<PickerProject>;
  readonly query: string;
}): PickerSections<Thread> {
  const projects = new Map(input.projects.map((project) => [project.id, project]));
  const eligible = input.threads.filter((thread) => {
    const project = projects.get(thread.projectId);
    return (
      project !== undefined &&
      !project.bots &&
      !isBotThreadId(thread.id) &&
      thread.archivedAt === null &&
      !thread.deletedAt
    );
  });
  const query = input.query.trim().toLocaleLowerCase();
  if (query !== "") {
    const recent = eligible
      .filter((thread) =>
        [thread.title, thread.branch ?? "", projects.get(thread.projectId)!.title].some((text) =>
          text.toLocaleLowerCase().includes(query),
        ),
      )
      .toSorted(byUpdated);
    return { pinned: [], working: [], recent, byProject: [] };
  }
  const pinned = eligible
    .filter((thread) => thread.pinnedAt)
    .toSorted((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? ""));
  const working = eligible.filter((thread) => isThreadWorking(thread)).toSorted(byUpdated);
  const recent = eligible.toSorted(byUpdated).slice(0, RECENT);
  const byProject = input.projects
    .filter((project) => !project.bots)
    .map((project) => ({
      project,
      threads: eligible.filter((thread) => thread.projectId === project.id).toSorted(byUpdated),
    }))
    .filter((group) => group.threads.length > 0)
    .toSorted((a, b) => a.project.title.localeCompare(b.project.title));
  return { pinned, working, recent, byProject };
}
