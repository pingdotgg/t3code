import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";

import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { scopedProjectKey, scopeProjectRef } from "../environment/scoped.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

type RemovalMember = Pick<EnvironmentProject, "id" | "environmentId">;

const removalKey = (member: RemovalMember) =>
  scopedProjectKey(scopeProjectRef(member.environmentId, member.id));

/** Checkouts being removed. App-wide, because a removal outlives the page that started it. */
export const removingProjectsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("project-removal:running"),
);

export const isRemovingAny = (
  removing: ReadonlySet<string>,
  members: ReadonlyArray<RemovalMember>,
) => members.some((member) => removing.has(removalKey(member)));

/**
 * Runs `remove`, which deletes `members`, unless one of them is already being removed: a second
 * delete would fail once the first is done. Resolves null when skipped.
 */
export async function runProjectRemoval<A>(
  registry: AtomRegistry.AtomRegistry,
  members: ReadonlyArray<RemovalMember>,
  remove: () => Promise<A>,
): Promise<A | null> {
  if (isRemovingAny(registry.get(removingProjectsAtom), members)) return null;
  const keys = members.map(removalKey);
  registry.update(removingProjectsAtom, (current) => new Set([...current, ...keys]));
  try {
    return await remove();
  } finally {
    registry.update(
      removingProjectsAtom,
      (current) => new Set([...current].filter((key) => !keys.includes(key))),
    );
  }
}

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
    /** Every checkout of the project, `members` included; only `draftMoves` reads it. */
    readonly checkouts: ReadonlyArray<Pick<EnvironmentProject, "id" | "environmentId">>;
    readonly displayName: string;
    readonly threads: ReadonlyArray<Thread>;
    /** The members' threads this client does not hold: older settled threads its shell left out. */
    readonly unloadedThreadCount?: number;
    /** The shell sequence `threads` were read at, per environment. */
    readonly snapshotSequence?: (environmentId: EnvironmentId) => number | undefined;
  },
  resolve: M = mSource,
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

  // Read now, with `threads`: a later sequence would vouch for threads this confirm never counted.
  const sequences = new Map(
    members.map((member) => [
      member.environmentId,
      options.snapshotSequence?.(member.environmentId),
    ]),
  );
  /** What a member's delete sends so the server refuses threads this confirm did not count. */
  const confirmedThreads = (member: Pick<EnvironmentProject, "id" | "environmentId">) => {
    const snapshotSequence = sequences.get(member.environmentId);
    return snapshotSequence === undefined
      ? {}
      : {
          expectedThreadIds: projectThreads.flatMap((thread) =>
            thread.environmentId === member.environmentId && thread.projectId === member.id
              ? [thread.id]
              : [],
          ),
          snapshotSequence,
        };
  };

  /**
   * Where each removed checkout's unsent work goes, `to` being undefined when none is left. Call
   * once every delete has settled: a draft moved to a checkout that goes next would upload its
   * files there, and one dropped before a later delete fails would be lost for nothing.
   */
  const draftMoves = <Checkout extends Pick<EnvironmentProject, "id" | "environmentId">>(
    removed: ReadonlyArray<Checkout>,
  ) => {
    const left = options.checkouts.filter(
      (checkout) =>
        !removed.some(
          (gone) => gone.environmentId === checkout.environmentId && gone.id === checkout.id,
        ),
    );
    return removed.map((from) => ({
      from,
      // Uploads stay usable only on their own machine, so prefer another checkout there.
      to: left.find((checkout) => checkout.environmentId === from.environmentId) ?? left[0],
    }));
  };

  return {
    projectThreads,
    isWholeGroup,
    targetKind,
    confirmationMessage,
    confirmedThreads,
    draftMoves,
  };
}
