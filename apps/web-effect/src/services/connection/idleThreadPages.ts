import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  EnvironmentThreads,
  movedThreadCopyKeys,
  pendingSubagentRequestsByThread,
  ThreadCommandQueue,
  threadsThatWentIdle,
} from "@t3tools/client-runtime/state/threads";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ServerConfig as ServerConfigValue } from "@t3tools/contracts/server";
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

interface EnvironmentShells {
  readonly environmentId: EnvironmentId;
  readonly snapshot: OrchestrationV2ShellSnapshot;
  /** The tags the environment's tag filter hides, null while it is off. */
  readonly hiddenTags: ReadonlyArray<string> | null;
}

type ListedShell = ReturnType<typeof presentThreadShell>;
type ShellRequest = Parameters<typeof presentThreadShell>[2];

// A row that kept its wire object keeps its shell, so the saver can skip it as unchanged.
const presented = new WeakMap<
  OrchestrationV2ShellSnapshot["threads"][number],
  { readonly request: ShellRequest; readonly shell: ListedShell }
>();

const presentListed = (
  environmentId: EnvironmentId,
  thread: OrchestrationV2ShellSnapshot["threads"][number],
  request: ShellRequest,
) => {
  const known = presented.get(thread);
  if (known !== undefined && known.request === request) return known.shell;
  const shell = presentThreadShell(environmentId, thread, request);
  presented.set(thread, { request, shell });
  return shell;
};

/**
 * The rows the sidebar lists, as client-runtime's liveNavigationThreadShellsAtom: no thread the
 * tag filter hides, no task shown under a parent another environment lists, and no copy a move
 * left behind where the thread it continues as is listed.
 */
const listedThreads = (environments: ReadonlyArray<EnvironmentShells>) => {
  const unarchived = new Set(
    environments.flatMap(({ environmentId, snapshot }) =>
      snapshot.threads.map((thread) => threadKey({ environmentId, threadId: thread.id })),
    ),
  );
  const listed = environments.flatMap(({ environmentId, snapshot, hiddenTags }) => {
    const requests = pendingSubagentRequestsByThread(snapshot.threads);
    const hidden =
      hiddenTags === null ? null : tagHiddenThreadIds(environmentId, snapshot, hiddenTags);
    return snapshot.threads
      .filter(
        (thread) =>
          isListedThreadLineage(thread.lineage) &&
          (hidden === null || !hidden.has(thread.id)) &&
          (thread.delegatedFrom == null || !unarchived.has(threadKey(thread.delegatedFrom))),
      )
      .map((thread) => {
        const request = requests.get(thread.id);
        return presentListed(
          environmentId,
          thread,
          request === undefined ? null : request === "user_only_input" ? "user_input" : request,
        );
      });
  });
  const movedCopies = movedThreadCopyKeys(listed);
  return movedCopies.size === 0
    ? listed
    : listed.filter(
        (thread) =>
          !movedCopies.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
      );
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
  const previousByEnvironment = new Map<EnvironmentId, ReadonlyArray<ListedShell>>();
  const environmentShells = (environmentId: EnvironmentId) =>
    input.snapshots(environmentId).pipe(
      Stream.filterMap((snapshot) => Result.fromOption(snapshot, () => undefined)),
      Stream.zipLatest(input.hiddenTags(environmentId)),
      Stream.map(([snapshot, hiddenTags]): EnvironmentShells => ({
        environmentId,
        snapshot,
        hiddenTags,
      })),
    );
  // Whether a row is listed can depend on another environment, so every update reads them all.
  const saveIdlePages = (ids: ReadonlyArray<EnvironmentId>) =>
    Stream.mergeAll(ids.map(environmentShells), { concurrency: "unbounded" }).pipe(
      Stream.scan(
        () => new Map<EnvironmentId, EnvironmentShells>(),
        (latest, shells) => new Map(latest).set(shells.environmentId, shells),
      ),
      Stream.mapEffect((latest) =>
        Effect.map(DateTime.now, (now) => {
          const listed = listedThreads([...latest.values()]);
          return [...latest.keys()].map((environmentId) => {
            const rows = listed.filter((thread) => thread.environmentId === environmentId);
            const previous = previousByEnvironment.get(environmentId) ?? [];
            previousByEnvironment.set(environmentId, rows);
            // Streaming updates one row at a time, and a row that kept its object is already seen.
            const changed = rows.filter((thread, index) => thread !== previous[index]);
            if (changed.length === 0) return [];
            const result = threadsThatWentIdle(
              seenByEnvironment.get(environmentId) ?? new Map(),
              changed,
              DateTime.formatIso(now),
            );
            seenByEnvironment.set(environmentId, result.seen);
            return result.idle;
          });
        }),
      ),
      Stream.runForEach((idleByEnvironment) =>
        Effect.forEach(
          idleByEnvironment,
          (idle) => Effect.forEach(idle, input.save, { discard: true }),
          { concurrency: "unbounded", discard: true },
        ),
      ),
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
        for (const id of previousByEnvironment.keys()) {
          if (!ids.includes(id)) previousByEnvironment.delete(id);
        }
      }),
    ),
    Stream.switchMap((ids) => Stream.fromEffect(saveIdlePages(ids))),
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
