import {
  type EnvironmentId,
  isListedThreadLineage,
  type ProjectDeleteConfirmedThreads,
} from "@t3tools/contracts";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { mFallback, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

export function planProjectRemoval<
  Thread extends Pick<EnvironmentThreadShell, "id" | "environmentId" | "projectId" | "lineage">,
>(
  options: {
    readonly members: ReadonlyArray<
      Pick<EnvironmentProject, "id" | "environmentId" | "title" | "workspaceRoot"> & {
        readonly environmentLabel?: string | null;
      }
    >;
    readonly groupMemberCount: number;
    readonly hasOtherMembers: boolean;
    readonly displayName: string;
    readonly threads: ReadonlyArray<Thread>;
    /** The members' threads this client does not hold: older settled threads its shell left out. */
    readonly unloadedThreadCount?: number;
    /** The cut below which an environment's shell left settled threads out, when it did. */
    readonly olderSettledBefore?: (environmentId: EnvironmentId) => string | null | undefined;
    /** Whether an environment's server advertises `projectDeleteConfirmedThreads`. */
    readonly honorsConfirmedThreads?: (environmentId: EnvironmentId) => boolean;
  },
  resolve: M = mFallback,
) {
  const { members, groupMemberCount, hasOtherMembers, displayName, threads } = options;
  const memberKeys = new Set(members.map((member) => `${member.environmentId}:${member.id}`));
  const projectThreads = threads.filter((thread) =>
    memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
  );
  // Side chats and subagents go with their parent but never show in thread lists.
  const threadCount =
    projectThreads.filter((thread) => isListedThreadLineage(thread.lineage)).length +
    (options.unloadedThreadCount ?? 0);
  const isWholeGroup = members.length === groupMemberCount;
  const targetKind = hasOtherMembers || !isWholeGroup ? "checkout" : "project";
  const singleMember = members.length === 1 ? members[0]! : null;
  const targetLabel = singleMember?.title ?? displayName;
  const confirmationMessage = [
    threadCount > 0
      ? targetKind === "checkout"
        ? resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
      : targetKind === "checkout"
        ? resolve(msg`Remove checkout "${{ label: targetLabel }}"?`)
        : resolve(msg`Remove project "${{ label: targetLabel }}"?`),
    ...(singleMember
      ? [
          resolve(msg`Path: ${{ path: singleMember.workspaceRoot }}`),
          ...(singleMember.environmentLabel
            ? [resolve(msg`Environment: ${{ environment: singleMember.environmentLabel }}`)]
            : []),
        ]
      : [resolve(msg`This removes ${{ count: members.length }} grouped project entries.`)]),
    ...(threadCount > 0
      ? [
          resolve(
            msg(
              "Those threads and any archived threads are deleted from T3 Code. Provider sessions are kept.",
            ),
          ),
        ]
      : [
          resolve(
            msg("Any archived threads are deleted from T3 Code. Provider sessions are kept."),
          ),
        ]),
    isWholeGroup && !hasOtherMembers
      ? resolve(msg("This removes only the project entries, not the files on disk."))
      : resolve(msg("Other entries in this grouped project are unaffected.")),
    resolve(msg("This action cannot be undone.")),
  ].join("\n");

  /** What this confirm covers for one member, read now so a later thread is not part of it. */
  const olderSettledBefore = new Map(
    members.map(
      (member) =>
        [member.environmentId, options.olderSettledBefore?.(member.environmentId)] as const,
    ),
  );
  const confirmedIds = new Set(projectThreads.map((thread) => thread.id));
  /**
   * What to send with each member's delete, in `members` order. A server that does not advertise
   * the bound cannot enforce it and refuses every project that has threads without `force`. It gets
   * `force` only while `currentThreads` holds no listed thread the confirm left out; otherwise the
   * result is null and the caller asks again.
   */
  const deleteAuthorizations = (
    currentThreads: ReadonlyArray<Thread>,
  ): ReadonlyArray<
    { readonly force: true } | { readonly confirmedThreads: ProjectDeleteConfirmedThreads }
  > | null => {
    const authorizations = [];
    for (const member of members) {
      const ofMember = (thread: Thread) =>
        thread.environmentId === member.environmentId && thread.projectId === member.id;
      if (options.honorsConfirmedThreads?.(member.environmentId) !== true) {
        const gainedThread = currentThreads.some(
          (thread) =>
            ofMember(thread) &&
            isListedThreadLineage(thread.lineage) &&
            !confirmedIds.has(thread.id),
        );
        if (gainedThread) return null;
        authorizations.push({ force: true } as const);
        continue;
      }
      const before = olderSettledBefore.get(member.environmentId);
      authorizations.push({
        confirmedThreads: {
          threadIds: projectThreads.filter(ofMember).map((thread) => thread.id),
          ...(before == null ? {} : { olderSettledBefore: before }),
        },
      });
    }
    return authorizations;
  };

  return { projectThreads, isWholeGroup, targetKind, confirmationMessage, deleteAuthorizations };
}
