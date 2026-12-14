import {
  CommandId,
  type OrchestrationV2AppThread,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import type { ThreadTitleTopicGroup } from "@t3tools/provider-core/server/textGeneration";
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

const TOPIC_EXAMPLES = 5;
const TOPIC_CANDIDATES = 20;

/** The topic group a thread's title request chose, or none. */
export interface TopicChoice {
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly groupId: string | null;
}

type RuleSubject = Pick<
  OrchestrationV2AppThread,
  | "id"
  | "projectId"
  | "title"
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
    /** Topic groups an ungrouped thread may join, for its title call. Empty when it can join none. */
    readonly topicCandidates: (
      thread: RuleSubject,
    ) => Effect.Effect<ReadonlyArray<ThreadTitleTopicGroup>>;
    /**
     * Files a thread into the topic group its title request chose, while that request is still
     * pending and the thread is active and ungrouped. Call it before completing the request.
     */
    readonly fileByTopic: (choice: TopicChoice) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadGroupRules") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  // Held while a thread is read and filed, so the rule filer and the topic filer never race.
  const threadLocks = yield* KeyedLock.make<ThreadId>();
  const groupLocks = yield* ThreadGroupLocks;

  /**
   * Each rule group on this machine's threads, its most recently active copy first, with the
   * titles of its members in `projectId`. An archived member keeps the rule, so a group whose
   * members are all archived still files new threads.
   */
  const ruleGroups = Effect.fnUntraced(function* (projectId?: RuleSubject["projectId"]) {
    const { threads, archivedThreads } = yield* engine.getShellSnapshot();
    const newest = new Map<string, { group: ThreadGroup; at: number }>();
    // Every member counts as an example, also one placed by hand, which carries no rule.
    const titles = new Map<string, string[]>();
    for (const thread of [...threads, ...archivedThreads]) {
      if (!thread.group) continue;
      const examples = titles.get(thread.group.id) ?? [];
      if (thread.projectId === projectId && examples.length < TOPIC_EXAMPLES) {
        titles.set(thread.group.id, [...examples, thread.title]);
      }
      if (!thread.group.rule) continue;
      const at = DateTime.toEpochMillis(thread.updatedAt);
      if ((newest.get(thread.group.id)?.at ?? -1) < at) {
        newest.set(thread.group.id, {
          group: { ...handPlaced(thread.group), rule: thread.group.rule },
          at,
        });
      }
    }
    return [...newest.values()]
      .toSorted((a, b) => b.at - a.at)
      .map((entry) => ({ ...entry, titles: titles.get(entry.group.id) ?? [] }));
  });

  // An agent's launch puts the thread in its group, which refuses a thread filed first.
  const filingEnabled = (thread: RuleSubject) =>
    serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          settings.threadGroupsEnabled && listedOnItsOwn(thread) && thread.createdBy !== "agent",
      ),
    );

  const setGroup = Effect.fnUntraced(function* (
    thread: RuleSubject,
    group: ThreadGroup | null,
    byTopic = false,
  ) {
    return yield* engine.dispatch({
      type: "thread.group.set",
      commandId: CommandId.make(
        `server:group-rule:${yield* Clock.currentTimeMillis}:${yield* Random.nextInt}:${thread.id}`,
      ),
      threadId: thread.id,
      group,
      expectedGroup: thread.group ?? null,
      byRule: true,
      ...(byTopic ? { byTopic } : {}),
      ...(group?.rule ? { rule: group.rule } : {}),
    });
  });

  const topicCandidates: ThreadGroupRules["Service"]["topicCandidates"] = Effect.fn(
    "ThreadGroupRules.topicCandidates",
  )(
    function* (thread) {
      if (thread.group || !(yield* filingEnabled(thread))) return [];
      // Titles from other projects stay out of this project's title call.
      return (yield* ruleGroups(thread.projectId))
        .filter(({ group }) => group.rule?.topic === true)
        .slice(0, TOPIC_CANDIDATES)
        .map(({ group, titles }) => ({
          id: group.id,
          name: group.name,
          examples: titles.slice(0, TOPIC_EXAMPLES),
        }));
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => [])),
  );

  const fileByTopic: ThreadGroupRules["Service"]["fileByTopic"] = Effect.fn(
    "ThreadGroupRules.fileByTopic",
  )(
    function* ({ threadId, requestId, groupId }) {
      if (groupId === null) return;
      yield* threadLocks.withLock(
        threadId,
        // The group's lock keeps a rule edit from landing between this read and the write.
        groupLocks.withLock(
          groupId,
          Effect.gen(function* () {
            const thread = yield* engine.getThreadShell(threadId);
            if (
              thread === null ||
              thread.deletedAt !== null ||
              thread.archivedAt !== null ||
              thread.group ||
              thread.titleRegeneration?.requestId !== requestId ||
              !(yield* filingEnabled(thread))
            ) {
              return;
            }
            const target = (yield* ruleGroups()).find(
              ({ group }) => group.id === groupId && group.rule?.topic === true,
            );
            // expectedGroup null refuses the move if a hand placement lands after this read.
            if (target !== undefined) yield* setGroup(thread, target.group, true);
          }),
        ),
      );
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("filing a thread by topic failed", { threadId, cause }),
        ),
      ),
  );

  /** The group a thread moves to (null: out of its group), or undefined when it stays. */
  const planFiling = Effect.fnUntraced(function* (threadId: ThreadId, refileOnly: boolean) {
    const thread = yield* engine.getThreadShell(threadId);
    if (
      thread === null ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      !(yield* filingEnabled(thread))
    ) {
      return undefined;
    }
    const current = thread.group ?? null;
    if (current === null ? refileOnly : current.filedBy !== "rule") return undefined;
    if (current !== null && threadMatchesGroupRule(current.rule, thread)) return undefined;
    // A topic-filed thread never matched the globs, and stays until the user moves it.
    if (current?.filedByTopic === true) return undefined;
    const target = (yield* ruleGroups()).find(({ group }) =>
      threadMatchesGroupRule(group.rule, thread),
    );
    if (target === undefined && current === null) return undefined;
    return { thread, current, target: target?.group ?? null };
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
              yield* setGroup(plan.thread, plan.target);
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
            threadLocks.withLock(
              thread.id,
              fileThread(thread.id, event.type !== "thread.created" && wasNamed),
            ),
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread group rule event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, fileThread, topicCandidates, fileByTopic } satisfies ThreadGroupRules["Service"];
});

export const layer = Layer.effect(ThreadGroupRules, make).pipe(
  Layer.provide(ThreadGroupLocks.layer),
);
