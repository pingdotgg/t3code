import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";

/** A merge or close command an agent ran, with the pull requests it names. */
export interface AgentPullRequestEnd {
  /** A shell command gives bare numbers, T3's own merge tool gives `threadPullRequestKeyOf` keys. */
  readonly named: ReadonlySet<number | string> | "any";
  readonly succeeded: boolean;
  /** Set for T3's own merge tool, which can outlive the run that called it. */
  readonly viaTool?: true;
}

/**
 * Each thread's merges and closes, by command item or T3 tool call. One stays while it runs and, if it succeeded,
 * until the read at its end is done. That read ends the watch without a wake, so a goal must not
 * pause for the watch meanwhile.
 */
export class AgentPullRequestEnds extends Context.Service<
  AgentPullRequestEnds,
  {
    readonly byThread: Map<ThreadId, Map<string, AgentPullRequestEnd>>;
    /**
     * Runs a merge a T3 tool makes for a thread. The tool reports it because providers can hide
     * the call from the timeline, as OpenCode does inside an `execute` script.
     */
    readonly trackMerge: <A, E, R>(
      threadId: ThreadId,
      named: ReadonlySet<string> | "any",
      merge: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Tool merges that ended and still need the read that lets them go. */
    readonly endedMerges: Queue.Dequeue<{ readonly threadId: ThreadId; readonly id: string }>;
  }
>()("t3/orchestration-v2/AgentPullRequestEnds") {}

export const layer = Layer.effect(
  AgentPullRequestEnds,
  Effect.gen(function* () {
    const byThread = new Map<ThreadId, Map<string, AgentPullRequestEnd>>();
    const endedMerges = yield* Queue.unbounded<{ threadId: ThreadId; id: string }>();
    let calls = 0;
    return AgentPullRequestEnds.of({
      byThread,
      endedMerges,
      trackMerge: Effect.fn("AgentPullRequestEnds.trackMerge")(function* <A, E, R>(
        threadId: ThreadId,
        named: ReadonlySet<string> | "any",
        merge: Effect.Effect<A, E, R>,
      ) {
        const id = `merge-tool:${++calls}`;
        const ends = byThread.get(threadId) ?? new Map<string, AgentPullRequestEnd>();
        byThread.set(threadId, ends);
        ends.set(id, { named, succeeded: false, viaTool: true });
        return yield* merge.pipe(
          Effect.onExit((exit) => {
            ends.set(id, { named, succeeded: Exit.isSuccess(exit), viaTool: true });
            return Queue.offer(endedMerges, { threadId, id });
          }),
        );
      }),
    });
  }),
);

export const endsPullRequest = ({ named }: AgentPullRequestEnd, key: ThreadPullRequestKey) =>
  named === "any" || named.has(key.number) || named.has(threadPullRequestKeyOf(key));
