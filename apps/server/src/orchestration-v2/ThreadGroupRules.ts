import {
  CommandId,
  type OrchestrationV2AppThread,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { threadMatchesGroupRule } from "@t3tools/shared/threadGroupRule";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { handPlaced, listedOnItsOwn, ThreadGroupLocks } from "./threadGroups.ts";

type RuleSubject = Pick<
  OrchestrationV2AppThread,
  | "id"
  | "branch"
  | "worktreePath"
  | "group"
  | "lineage"
  | "delegatedFrom"
  | "workflowRun"
  | "createdBy"
>;

/**
 * Files threads into groups whose rule matches their branch or worktree. It never moves a thread
 * that the user or an agent placed; it moves a thread it filed when that thread stops matching.
 */
export class ThreadGroupRules extends Context.Service<
  ThreadGroupRules,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Files one thread, or moves a rule-filed one out. `refileOnly` leaves an ungrouped one. */
    readonly fileThread: (threadId: ThreadId, refileOnly?: boolean) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadGroupRules") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const groupLocks = yield* ThreadGroupLocks;

  /**
   * Each rule group on this machine's threads, its most recently active copy first. An archived
   * member keeps the rule, so a group whose members are all archived still files new threads.
   */
  const ruleGroups = Effect.fnUntraced(function* () {
    const { threads, archivedThreads } = yield* engine.getShellSnapshot();
    const newest = new Map<string, { group: ThreadGroup; at: number }>();
    for (const thread of [...threads, ...archivedThreads]) {
      if (!thread.group?.rule) continue;
      const at = DateTime.toEpochMillis(thread.updatedAt);
      if ((newest.get(thread.group.id)?.at ?? -1) < at) {
        newest.set(thread.group.id, {
          group: { ...handPlaced(thread.group), rule: thread.group.rule },
          at,
        });
      }
    }
    return [...newest.values()].toSorted((a, b) => b.at - a.at).map(({ group }) => group);
  });

  /** The group a thread moves to (null: out of its group), or undefined when it stays. */
  const planFiling = Effect.fnUntraced(function* (threadId: ThreadId, refileOnly: boolean) {
    if (!(yield* serverSettings.getSettings).threadGroupsEnabled) return undefined;
    const thread = yield* engine.getThreadShell(threadId);
    // An agent's launch puts the thread in its group, which refuses a thread filed first.
    if (
      thread === null ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      !listedOnItsOwn(thread) ||
      thread.createdBy === "agent"
    ) {
      return undefined;
    }
    const current = thread.group ?? null;
    if (current === null ? refileOnly : current.filedBy !== "rule") return undefined;
    if (current !== null && threadMatchesGroupRule(current.rule, thread)) return undefined;
    const target = (yield* ruleGroups()).find((group) =>
      threadMatchesGroupRule(group.rule, thread),
    );
    if (target === undefined && current === null) return undefined;
    return { thread, current, target: target ?? null };
  });

  const fileThread: ThreadGroupRules["Service"]["fileThread"] = Effect.fn(
    "ThreadGroupRules.fileThread",
  )(
    function* (threadId, refileOnly = false) {
      let retried = false;
      // A rule edit can land while the locks are taken: then plan again by the rules as they are.
      while (true) {
        const planned = yield* planFiling(threadId, refileOnly);
        if (planned === undefined) return;
        const ids = [planned.current?.id, planned.target?.id].filter((id) => id !== undefined);
        // Sorted, so two filers that each take both groups take them in the same order.
        const filed = yield* [...new Set(ids)]
          .toSorted()
          .reduce(
            (effect, id) => groupLocks.withLock(id, effect),
            Effect.gen(function* () {
              const plan = yield* planFiling(threadId, refileOnly);
              if (plan === undefined) return true;
              if (
                plan.current?.id !== planned.current?.id ||
                plan.target?.id !== planned.target?.id
              ) {
                return false;
              }
              yield* engine.dispatch({
                type: "thread.group.set",
                commandId: CommandId.make(
                  `server:group-rule:${yield* Clock.currentTimeMillis}:${yield* Random.nextInt}:${plan.thread.id}`,
                ),
                threadId: plan.thread.id,
                group: plan.target,
                expectedGroup: plan.current,
                byRule: true,
                ...(plan.target?.rule ? { rule: plan.target.rule } : {}),
              });
              return true;
            }),
          )
          .pipe(
            // A branch change can land between the plan and the dispatch: plan once more by it.
            Effect.catchTags({
              OrchestratorDispatchError: (error) => {
                if (retried) return Effect.fail(error);
                retried = true;
                return Effect.succeed(false);
              },
            }),
          );
        if (filed) return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("filing a thread by its group rules failed", {
            threadId,
            cause,
          }),
        ),
      ),
  );

  const start: ThreadGroupRules["Service"]["start"] = Effect.fn("ThreadGroupRules.start")(
    function* () {
      const reactions = yield* KeyedLock.makeRunner<ThreadId>();
      const workspaces = new Map<ThreadId, string>();
      // Threads that had a workspace of their own. A new worktree's temporary branch does not count.
      const named = new Set<ThreadId>();
      const groupIds = new Map<ThreadId, string | null>();
      const workspaceOf = (thread: Pick<RuleSubject, "branch" | "worktreePath">) =>
        thread.branch === null && thread.worktreePath === null
          ? ""
          : `${thread.branch}\n${thread.worktreePath}`;
      const see = (thread: Pick<RuleSubject, "id" | "branch" | "worktreePath" | "group">) => {
        workspaces.set(thread.id, workspaceOf(thread));
        groupIds.set(thread.id, thread.group?.id ?? null);
        if (
          workspaceOf(thread) !== "" &&
          (thread.branch === null || !isTemporaryWorktreeBranch(thread.branch))
        ) {
          named.add(thread.id);
        }
      };
      const snapshot = yield* engine
        .getShellSnapshot({ location: "active" })
        .pipe(Effect.orElseSucceed(() => null));
      for (const thread of snapshot?.threads ?? []) see(thread);
      // Following from the snapshot misses no thread created while this started.
      const events =
        snapshot === null
          ? engine.streamDomainEvents
          : engine.streamDomainEventsFrom(snapshot.snapshotSequence);
      yield* forkParked(
        Stream.runForEach(events, (event) => {
          if (event.type === "thread.deleted") {
            workspaces.delete(event.threadId);
            named.delete(event.threadId);
            groupIds.delete(event.threadId);
          }
          // The active snapshot skips archived threads, so learn their workspace when they return.
          if (event.type === "thread.unarchived") see(event.payload);
          // A thread taken out of a group by hand stays out, even before its branch is named.
          // This event also carries tag changes, so only a group-to-none change counts.
          if (event.type === "thread.tags-updated") {
            // A thread missed since the restart, such as an archived one, may have had a group.
            if (groupIds.get(event.threadId) !== null && !event.payload.group) {
              named.add(event.threadId);
            }
            groupIds.set(event.threadId, event.payload.group?.id ?? null);
          }
          if (event.type !== "thread.created" && event.type !== "thread.metadata-updated") {
            return Effect.void;
          }
          const thread = event.payload;
          // A thread this map missed counts as empty. Only a new one is loose: one missed after a
          // restart, such as an archived one, may be one the user took out.
          const previous = workspaces.get(thread.id) ?? "";
          const wasNamed =
            named.has(thread.id) || (event.type !== "thread.created" && !workspaces.has(thread.id));
          see(thread);
          // Metadata events also carry title edits. Only a new branch or worktree refiles.
          if (event.type === "thread.metadata-updated" && previous === workspaceOf(thread)) {
            return Effect.void;
          }
          // A loose thread joins a group until it has had a workspace of its own: after that it may
          // be one the user took out. Later changes only recheck threads a rule filed.
          return reactions.run(
            thread.id,
            fileThread(thread.id, event.type !== "thread.created" && wasNamed),
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread group rule event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, fileThread } satisfies ThreadGroupRules["Service"];
});

export const layer = Layer.effect(ThreadGroupRules, make).pipe(
  Layer.provide(ThreadGroupLocks.layer),
);
