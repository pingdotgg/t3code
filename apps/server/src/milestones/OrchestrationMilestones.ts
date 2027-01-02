import type {
  GuestMessageId,
  GuestShareId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type MilestoneActor,
  type MilestoneEvent,
  type MilestoneInputKind,
  MilestoneId,
} from "@t3tools/contracts/milestones";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { combinePullRequestWatchWakes } from "../orchestration-v2/pullRequestWatch.ts";
import { forkParked } from "../serverActivation.ts";
import * as MilestoneHub from "./MilestoneHub.ts";

const inputKind = (kind: OrchestrationV2RuntimeRequest["kind"]): MilestoneInputKind | null => {
  switch (kind) {
    case "user_input":
    case "mcp-elicitation":
      return "user_input";
    case "command":
    case "file-read":
    case "file-change":
    case "permission":
      return "approval";
    default:
      return null;
  }
};

// Matches the milestones the hub keeps.
const WAKES_KEPT = 1_000;

/** Turns orchestration events into thread, guest and pull request watch milestones. */
export class OrchestrationMilestones extends Context.Service<
  OrchestrationMilestones,
  {
    /**
     * Returns once the pending guest requests are read. Run it after startup recovery, whose events
     * are not news, and before commands are accepted, or a request answered first is never told.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/milestones/OrchestrationMilestones") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const hub = yield* MilestoneHub.MilestoneHub;
  // A record updated again after a restart is not news unless its change is from after it.
  const since = yield* DateTime.now;
  const isNew = (at: DateTime.Utc | string) =>
    DateTime.isGreaterThanOrEqualTo(typeof at === "string" ? DateTime.makeUnsafe(at) : at, since);
  /** Each thread's waiting guest messages, so a resolution is told once and a closed link is seen. */
  let guestPending = new Map<ThreadId, Map<GuestMessageId, GuestShareId>>();
  /** How many updates each recent pull request wake held, to tell the ones that join it later. */
  const wakeSizes = new Map<MessageId, number>();

  const envelope = (
    id: string,
    thread: OrchestrationV2AppThread,
    occurredAt: DateTime.Utc,
    actor: MilestoneActor,
  ) => ({
    id: MilestoneId.make(id),
    occurredAt: DateTime.formatIso(occurredAt),
    projectId: thread.projectId,
    threadId: thread.id,
    parentThreadId: thread.lineage.parentThreadId,
    actor,
    isSubagentChild: thread.lineage.relationshipToParent === "subagent",
    ...(thread.workflowRun === undefined ? {} : { workflowRunId: thread.workflowRun.runId }),
  });

  const guestMilestones = (
    thread: OrchestrationV2AppThread,
    occurredAt: DateTime.Utc,
  ): ReadonlyArray<MilestoneEvent> => {
    const share = thread.guestShare ?? null;
    const before = guestPending.get(thread.id) ?? new Map<GuestMessageId, GuestShareId>();
    const pending = new Map<GuestMessageId, GuestShareId>();
    const out: Array<MilestoneEvent> = [];
    const resolved = (
      shareId: GuestShareId,
      guestMessageId: GuestMessageId,
      resolution: "sent" | "dismissed" | "closed",
    ) =>
      out.push({
        ...envelope(`thread.guest_request_resolved:${guestMessageId}`, thread, occurredAt, {
          type: "user",
        }),
        type: "thread.guest_request_resolved",
        shareId,
        guestMessageId,
        resolution,
      });
    if (share !== null) {
      const guest: MilestoneActor = {
        type: "guest",
        id: share.id,
        ...(share.guestName === null ? {} : { label: share.guestName }),
      };
      for (const message of share.messages) {
        if (message.status !== "pending") {
          if (before.has(message.id)) resolved(share.id, message.id, message.status);
          continue;
        }
        pending.set(message.id, share.id);
        if (before.has(message.id) || !isNew(message.submittedAt)) continue;
        out.push({
          ...envelope(`thread.guest_request:${message.id}`, thread, occurredAt, guest),
          type: "thread.guest_request",
          shareId: share.id,
          guestMessageId: message.id,
        });
      }
    }
    // Gone from the share without an answer: the link was closed or replaced.
    for (const [guestMessageId, shareId] of before) {
      if (share?.messages.some((message) => message.id === guestMessageId) !== true) {
        resolved(shareId, guestMessageId, "closed");
      }
    }
    if (pending.size === 0) guestPending.delete(thread.id);
    else guestPending.set(thread.id, pending);
    return out;
  };

  // Runs for every domain event, token deltas included; most return before reading anything.
  const handle: OrchestrationMilestones["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      const out: Array<MilestoneEvent> = [];
      switch (event.type) {
        case "run.updated": {
          const run = event.payload;
          if (run.completedAt === null || !isNew(run.completedAt)) return;
          // A queued run cancelled before it started did no work worth telling of.
          if (run.startedAt === null && run.status === "cancelled") return;
          if (
            run.status !== "completed" &&
            run.status !== "failed" &&
            run.status !== "interrupted" &&
            run.status !== "cancelled"
          ) {
            return;
          }
          const thread = yield* projections.getThread(event.threadId);
          // Retrying a worktree setup ends the same run again, and the hub drops an id it has seen.
          const settledId =
            run.startedAt === null ? `${run.id}:${DateTime.formatIso(run.completedAt)}` : run.id;
          out.push({
            ...envelope(`thread.run_settled:${settledId}`, thread, run.completedAt, {
              type: "agent",
              id: run.providerInstanceId,
            }),
            type: "thread.run_settled",
            runId: run.id,
            outcome: run.status,
          });
          break;
        }
        case "runtime-request.updated": {
          const request = event.payload;
          const kind = inputKind(request.kind);
          if (kind === null) return;
          if (request.status === "pending") {
            if (!isNew(request.createdAt)) return;
            const thread = yield* projections.getThread(event.threadId);
            out.push({
              ...envelope(`thread.needs_input:${request.id}`, thread, request.createdAt, {
                type: "agent",
              }),
              type: "thread.needs_input",
              requestId: request.id,
              kind,
            });
          } else {
            const at = request.resolvedAt ?? event.occurredAt;
            if (!isNew(at)) return;
            const thread = yield* projections.getThread(event.threadId);
            out.push({
              ...envelope(`thread.input_resolved:${request.id}`, thread, at, {
                type: request.status === "resolved" ? "user" : "system",
              }),
              type: "thread.input_resolved",
              requestId: request.id,
              kind,
              resolution: request.status,
            });
          }
          break;
        }
        case "thread.guest-share-updated":
          out.push(...guestMilestones(event.payload, event.occurredAt));
          break;
        // Archiving and deleting end the link without a guest-share update.
        case "thread.archived":
        case "thread.deleted":
          out.push(...guestMilestones({ ...event.payload, guestShare: null }, event.occurredAt));
          break;
        case "message.updated": {
          const message = event.payload;
          const source = message.notification?.source;
          if (source?.kind !== "monitor" || source.pullRequest === undefined) return;
          if (!isNew(message.createdAt)) return;
          const all = [source.pullRequest, ...(source.otherPullRequests ?? [])];
          const told = wakeSizes.get(message.id) ?? 0;
          wakeSizes.set(message.id, all.length);
          if (wakeSizes.size > WAKES_KEPT) wakeSizes.delete(wakeSizes.keys().next().value!);
          // Updates that arrive while a wake is queued join its end. Other rewrites add none.
          const stamps = all.slice(told);
          if (stamps.length === 0) return;
          const [first, ...rest] = (told === 0 ? [] : stamps).flatMap(({ section }) =>
            section === undefined
              ? []
              : [
                  {
                    text: section.text,
                    notification: {
                      source: { kind: "monitor" as const },
                      outcome: section.outcome,
                      summary: section.summary,
                    },
                  },
                ],
          );
          const { outcome, summary } =
            first === undefined
              ? message.notification!
              : combinePullRequestWatchWakes([first, ...rest]).notification;
          const thread = yield* projections.getThread(event.threadId);
          out.push({
            ...envelope(
              told === 0
                ? `pr.watch_wake:${message.id}`
                : `pr.watch_wake:${message.id}:${event.id}`,
              thread,
              told === 0 ? message.createdAt : message.updatedAt,
              { type: "system", label: "pull request watch" },
            ),
            type: "pr.watch_wake",
            pullRequests: stamps.map(({ host, repository, number }) => ({
              host,
              repository,
              number,
            })),
            outcome,
            summary,
            watchEnded: stamps.some((stamp) => stamp.watchEnded === true),
          });
          break;
        }
        default:
          return;
      }
      yield* Effect.forEach(out, hub.publish, { discard: true });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("deriving a milestone failed", { threadId: event.threadId, cause }),
        ),
      ),
  );

  const start: OrchestrationMilestones["Service"]["start"] = Effect.fn(
    "OrchestrationMilestones.start",
  )(function* () {
    const snapshot = yield* projections
      .getPendingGuestSnapshot()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Reading pending guest requests failed", { cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
    if (snapshot) guestPending = snapshot.pending;
    const events = snapshot
      ? engine.streamDomainEventsFrom(snapshot.snapshotSequence)
      : engine.streamDomainEvents;
    yield* forkParked(
      Stream.runForEach(events, handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration milestone stream failed", { cause }),
        ),
      ),
    );
  });

  return OrchestrationMilestones.of({ start, handle });
});

export const layer = Layer.effect(OrchestrationMilestones, make);
