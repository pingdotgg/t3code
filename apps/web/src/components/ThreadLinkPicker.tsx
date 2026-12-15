import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  type EnvironmentId,
  type ThreadId,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
  threadIssueKeysEqual,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { CheckIcon, MessageSquareIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useProjects } from "~/state/entities";
import { useThreadSearch } from "~/state/queries";
import { environmentThreadShells } from "~/state/threads";
import { textDirection } from "~/textDirection";

import { threadLinkMatcher } from "./ThreadLinkPicker.logic";
import { Command, CommandInput, CommandItem, CommandList } from "./ui/command";

function sameThreadIssues(
  previous: readonly ThreadIssueLink[] | undefined,
  next: readonly ThreadIssueLink[] | undefined,
): boolean {
  if (previous === next) return true;
  const a = previous ?? [];
  const b = next ?? [];
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    return other !== undefined && threadIssueKeysEqual(item, other);
  });
}

function sameThreadPullRequests(
  previous: readonly ThreadPullRequestLink[] | undefined,
  next: readonly ThreadPullRequestLink[] | undefined,
): boolean {
  if (previous === next) return true;
  const a = visibleThreadPullRequests(previous ?? []);
  const b = visibleThreadPullRequests(next ?? []);
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    return other !== undefined && threadPullRequestKeysEqual(item, other);
  });
}

const threadLinkPickerThreadsAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(environmentThreadShells.visibleThreadShellsAtom)
      .filter((thread) => thread.environmentId === environmentId && thread.archivedAt === null)
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
  ).pipe(
    Atom.withEquality(
      (
        previous: ReadonlyArray<EnvironmentThreadShell>,
        next: ReadonlyArray<EnvironmentThreadShell>,
      ) =>
        previous.length === next.length &&
        previous.every((thread, index) => {
          const other = next[index];
          return (
            other !== undefined &&
            thread.environmentId === other.environmentId &&
            thread.id === other.id &&
            thread.projectId === other.projectId &&
            thread.title === other.title &&
            sameThreadIssues(thread.issues, other.issues) &&
            sameThreadPullRequests(thread.pullRequests, other.pullRequests)
          );
        }),
    ),
    Atom.setIdleTTL(5 * 60_000),
  ),
);

/** Search over an environment's unarchived threads, to link one to a pull request or an issue. */
export function ThreadLinkPicker({
  environmentId,
  pending,
  isLinked,
  onSelect,
}: {
  environmentId: EnvironmentId;
  pending: boolean;
  isLinked: (thread: EnvironmentThreadShell) => boolean;
  onSelect: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const threads = useAtomValue(threadLinkPickerThreadsAtomFamily(environmentId));
  const projects = useProjects();
  const [query, setQuery] = useState("");
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch([environmentId], query, { titlesOnly: true });
  const projectNames = new Map(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project.title]),
  );
  const matches = threadLinkMatcher(query);
  const candidates = threads.filter((thread) =>
    matches(`${thread.title} ${projectNames.get(thread.projectId) ?? ""}`),
  );
  return (
    <Command mode="none" value={query} onValueChange={setQuery} aria-label={gt("Choose a thread")}>
      <CommandInput placeholder={gt("Search threads or projects...")} disabled={pending} />
      <CommandList className="max-h-80 overflow-y-auto">
        {candidates.length === 0 ? (
          <div className="px-3 py-6 text-center text-sm text-muted-foreground">
            <T>No active threads found.</T>
          </div>
        ) : (
          candidates.map((thread) => {
            const linked = isLinked(thread);
            return (
              <CommandItem
                key={thread.id}
                value={thread.id}
                disabled={pending || linked}
                onClick={() => onSelect(thread.id)}
              >
                <MessageSquareIcon aria-hidden className="size-4 shrink-0" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate" dir={textDirection(thread.title)}>
                    {thread.title || gt("Untitled thread")}
                  </span>
                  <span
                    className="truncate text-xs text-muted-foreground"
                    dir={textDirection(projectNames.get(thread.projectId) ?? "")}
                  >
                    {projectNames.get(thread.projectId)}
                  </span>
                </span>
                {linked ? (
                  <>
                    <CheckIcon aria-hidden className="size-3.5" />
                    <span className="text-xs text-muted-foreground">
                      <T context="thread is linked">Linked</T>
                    </span>
                  </>
                ) : null}
              </CommandItem>
            );
          })
        )}
      </CommandList>
    </Command>
  );
}
