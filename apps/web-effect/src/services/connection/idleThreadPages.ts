import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentThreads,
  pendingSubagentRequestsByThread,
  ThreadCommandQueue,
  threadsThatWentIdle,
} from "@t3tools/client-runtime/state/threads";
import {
  type EnvironmentId,
  isListedThreadLineage,
  type OrchestrationV2ShellSnapshot,
  type ScopedThreadRef,
  type ServerConfig as ServerConfigValue,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";

import { tagHiddenThreadIds } from "../../model.ts";
import { hiddenThreadTagChanges } from "../ServerConfig.ts";

type Seen = Parameters<typeof threadsThatWentIdle>[0];

/**
 * The rows the sidebar lists, as client-runtime's navigation thread shells: a thread the
 * environment's tag filter hides is left out too.
 */
const listedThreads = (
  environmentId: EnvironmentId,
  snapshot: OrchestrationV2ShellSnapshot,
  hiddenTags: ReadonlyArray<string> | null,
) => {
  const requests = pendingSubagentRequestsByThread(snapshot.threads);
  const hidden =
    hiddenTags === null ? null : tagHiddenThreadIds(environmentId, snapshot, hiddenTags);
  return snapshot.threads
    .filter(
      (thread) =>
        isListedThreadLineage(thread.lineage) && (hidden === null || !hidden.has(thread.id)),
    )
    .map((thread) => {
      const request = requests.get(thread.id);
      return presentThreadShell(
        environmentId,
        thread,
        request === undefined ? null : request === "user_only_input" ? "user_input" : request,
      );
    });
};

/**
 * apps/web's idle thread page saver: each listed thread's latest page is saved as it stops
 * working, whatever screen shows, so opening it paints from the saved copy. Saves run one at a
 * time per environment, so a burst of finished threads cannot crowd its socket.
 */
export const startIdleThreadPageSaver = (input: {
  readonly environmentIds: Stream.Stream<ReadonlyArray<EnvironmentId>>;
  readonly snapshots: (
    environmentId: EnvironmentId,
  ) => Stream.Stream<Option.Option<OrchestrationV2ShellSnapshot>>;
  /** The tags the environment's tag filter hides, null while it is off. */
  readonly hiddenTags: (
    environmentId: EnvironmentId,
  ) => Stream.Stream<ReadonlyArray<string> | null>;
  readonly save: (ref: ScopedThreadRef) => Effect.Effect<void>;
}) => {
  // Outlives a restart of the environment streams, so a change to the list loses no transition.
  const seenByEnvironment = new Map<EnvironmentId, Seen>();
  const saveIdlePages = (environmentId: EnvironmentId) =>
    input.snapshots(environmentId).pipe(
      Stream.filterMap((snapshot) => Result.fromOption(snapshot, () => undefined)),
      Stream.zipLatest(input.hiddenTags(environmentId)),
      Stream.mapEffect(([snapshot, hiddenTags]) =>
        Effect.map(DateTime.now, (now) => {
          const result = threadsThatWentIdle(
            seenByEnvironment.get(environmentId) ?? new Map(),
            listedThreads(environmentId, snapshot, hiddenTags),
            DateTime.formatIso(now),
          );
          seenByEnvironment.set(environmentId, result.seen);
          return result.idle;
        }),
      ),
      Stream.runForEach((idle) => Effect.forEach(idle, input.save, { discard: true })),
    );
  return input.environmentIds.pipe(
    Stream.changesWith(
      (left, right) =>
        left.length === right.length && left.every((id, index) => id === right[index]),
    ),
    Stream.tap((ids) =>
      Effect.sync(() => {
        for (const id of seenByEnvironment.keys()) {
          if (!ids.includes(id)) seenByEnvironment.delete(id);
        }
      }),
    ),
    Stream.switchMap((ids) =>
      Stream.mergeAll(
        ids.map((id) => Stream.fromEffect(saveIdlePages(id))),
        { concurrency: "unbounded" },
      ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );
};

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const queue = yield* ThreadCommandQueue.ThreadCommandQueue;
    const threads = yield* EnvironmentThreads.EnvironmentThreads;
    const servers = yield* EnvironmentServers.EnvironmentServers;
    yield* startIdleThreadPageSaver({
      environmentIds: SubscriptionRef.changes(registry.entries).pipe(
        Stream.map((entries) => [...entries.keys()]),
      ),
      snapshots: queue.snapshots,
      hiddenTags: (environmentId) =>
        servers.config(environmentId).pipe(
          Stream.filter((config): config is ServerConfigValue => config !== null),
          hiddenThreadTagChanges,
        ),
      save: threads.saveLatestPage,
    });
  }),
);
