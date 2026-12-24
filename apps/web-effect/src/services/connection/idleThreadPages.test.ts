import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { startIdleThreadPageSaver } from "./idleThreadPages.ts";

const environmentId = EnvironmentId.make("environment-idle-pages");
const decodeShell = Schema.decodeSync(OrchestrationV2ThreadShell);

const shell = (id: string, working: boolean, parentThreadId: string | null = null) =>
  decodeShell({
    id,
    projectId: "proj-1",
    title: id,
    providerInstanceId: "devReplay",
    modelSelection: { instanceId: "devReplay", model: "showcase" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: parentThreadId ?? id,
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: `${id}-run`,
    activeRunId: working ? `${id}-run` : null,
    status: working ? "running" : "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: DateTime.makeUnsafe("2026-12-07T10:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-07T10:00:00.000Z"),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  });

const snapshot = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): Option.Option<OrchestrationV2ShellSnapshot> =>
  Option.some({
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [],
    threads,
    archivedThreads: [],
  });

it.effect("saves a listed thread's latest page once it stops working, as apps/web", () =>
  Effect.gen(function* () {
    const snapshots = yield* SubscriptionRef.make(
      snapshot([shell("a", true), shell("b", false), shell("child", true, "a")]),
    );
    const saved = yield* Queue.unbounded<ScopedThreadRef>();
    // Each snapshot the saver reads; taking one means every earlier snapshot is handled.
    const read = yield* Queue.unbounded<void>();
    yield* startIdleThreadPageSaver({
      environmentIds: SubscriptionRef.changes(yield* SubscriptionRef.make([environmentId])),
      snapshots: () =>
        SubscriptionRef.changes(snapshots).pipe(Stream.tap(() => Queue.offer(read, undefined))),
      hiddenTags: () => Stream.succeed(null),
      save: (ref) => Queue.offer(saved, ref),
    });
    yield* Queue.take(read);

    // A subagent shown under its parent is not listed, and a thread idle when first seen is left.
    yield* SubscriptionRef.set(
      snapshots,
      snapshot([shell("a", false), shell("b", false), shell("child", false, "a")]),
    );
    expect(yield* Queue.take(saved)).toEqual({ environmentId, threadId: "a" });
    yield* SubscriptionRef.set(snapshots, snapshot([shell("c", true)]));
    yield* Queue.take(read);
    yield* Queue.take(read);
    yield* SubscriptionRef.set(snapshots, snapshot([shell("c", false)]));
    expect(yield* Queue.take(saved)).toEqual({ environmentId, threadId: "c" });
  }).pipe(Effect.scoped),
);

it.effect(
  "leaves a thread the tag filter hides unsaved, as apps/web lists only shown threads",
  () =>
    Effect.gen(function* () {
      const tagged = (id: string, working: boolean) => ({ ...shell(id, working), tags: ["noise"] });
      const snapshots = yield* SubscriptionRef.make(
        snapshot([tagged("hidden", true), shell("shown", true)]),
      );
      const saved = yield* Queue.unbounded<ScopedThreadRef>();
      const read = yield* Queue.unbounded<void>();
      yield* startIdleThreadPageSaver({
        environmentIds: SubscriptionRef.changes(yield* SubscriptionRef.make([environmentId])),
        snapshots: () =>
          SubscriptionRef.changes(snapshots).pipe(Stream.tap(() => Queue.offer(read, undefined))),
        hiddenTags: () => Stream.succeed(["noise"]),
        save: (ref) => Queue.offer(saved, ref),
      });
      yield* Queue.take(read);
      yield* SubscriptionRef.set(
        snapshots,
        snapshot([tagged("hidden", false), shell("shown", false)]),
      );
      expect(yield* Queue.take(saved)).toEqual({ environmentId, threadId: "shown" });
      expect(yield* Queue.size(saved)).toBe(0);
    }).pipe(Effect.scoped),
);

it.effect(
  "leaves a task listed under another machine's parent and a moved thread's copy unsaved, as apps/web",
  () =>
    Effect.gen(function* () {
      const other = EnvironmentId.make("environment-idle-pages-other");
      const copy = (working: boolean) => ({
        ...shell("copy", working),
        handoff: {
          state: "departed" as const,
          handoffId: "handoff-1",
          environmentId: other,
          label: "Other",
          threadId: ThreadId.make("moved"),
        },
      });
      const task = (working: boolean) => ({
        ...shell("task", working),
        delegatedFrom: { environmentId, threadId: ThreadId.make("parent"), title: "parent" },
      });
      const here = yield* SubscriptionRef.make(snapshot([shell("parent", false), copy(true)]));
      const there = yield* SubscriptionRef.make(
        snapshot([task(true), shell("moved", true), shell("flush", false)]),
      );
      const saved = yield* Queue.unbounded<ScopedThreadRef>();
      const read = yield* Queue.unbounded<void>();
      yield* startIdleThreadPageSaver({
        environmentIds: SubscriptionRef.changes(
          yield* SubscriptionRef.make([environmentId, other]),
        ),
        snapshots: (id) =>
          SubscriptionRef.changes(id === environmentId ? here : there).pipe(
            Stream.tap(() => Queue.offer(read, undefined)),
          ),
        hiddenTags: () => Stream.succeed(null),
        save: (ref) => Queue.offer(saved, ref),
      });
      yield* Queue.take(read);
      yield* Queue.take(read);
      yield* SubscriptionRef.set(here, snapshot([shell("parent", false), copy(false)]));
      yield* SubscriptionRef.set(
        there,
        snapshot([task(false), shell("moved", false), shell("flush", true)]),
      );
      expect(yield* Queue.take(saved)).toEqual({ environmentId: other, threadId: "moved" });
      // Updates are handled in order, so once this later save lands every earlier one has.
      yield* SubscriptionRef.set(
        there,
        snapshot([task(false), shell("moved", false), shell("flush", false)]),
      );
      expect(yield* Queue.take(saved)).toEqual({ environmentId: other, threadId: "flush" });
      expect(yield* Queue.size(saved)).toBe(0);
    }).pipe(Effect.scoped),
);
