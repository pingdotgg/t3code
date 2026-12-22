import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { v2Now, v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "./orchestrationCache.ts";
import {
  decodeStoredThreadSnapshot,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
  storedThreadIsOlderThan,
} from "./threadCacheEncoding.ts";

const environmentId = EnvironmentId.make("environment-thread-cache");
const otherThreadId = ThreadId.make("thread-parent");
const encodeOriginal = Schema.encodeEffect(
  Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
);

const itemBase = (index: number, threadId = v2ThreadId) => ({
  id: TurnItemId.make(`item-${threadId}-${index}`),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: index,
  status: "completed" as const,
  title: index % 2 === 0 ? null : `  Notice ${index}  `,
  startedAt: DateTime.add(v2Now, { seconds: index }),
  completedAt: index % 3 === 0 ? null : v2Now,
  updatedAt: v2Now,
});

const notice = (index: number, threadId = v2ThreadId) => ({
  ...itemBase(index, threadId),
  type: "system_notice" as const,
  message: `Notice ${index}`,
});

// Inherited rows come first, as in a fork, then local rows whose items alias turnItems.
function projectionWith(
  noticeCount: number,
  ...previews: OrchestrationV2TurnItem[]
): OrchestrationV2ThreadProjection {
  const inherited = Array.from({ length: 5 }, (_, index) => notice(index, otherThreadId));
  const turnItems = [
    ...previews,
    ...Array.from({ length: noticeCount }, (_, index) => notice(index + previews.length)),
  ];
  return {
    ...v2Projection,
    turnItems,
    visibleTurnItems: [
      ...inherited.map((item) => ({
        position: 0,
        visibility: "inherited" as const,
        sourceThreadId: otherThreadId,
        sourceItemId: item.id,
        item,
      })),
      ...turnItems.map((item) => ({
        position: 0,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
        item,
      })),
    ].map((row, position) => ({ ...row, position })),
  };
}

// Compact records omit visible local items, so keep the last one stored in turnItems.
const withHiddenLocalItem = (projection: OrchestrationV2ThreadProjection) => ({
  ...projection,
  visibleTurnItems: projection.visibleTurnItems.slice(0, -1),
});

const stored = (projection: OrchestrationV2ThreadProjection) => ({
  environmentId,
  threadId: v2ThreadId,
  snapshot: { snapshotSequence: 7, projection, historyCursor: null, hasMoreHistory: false },
});

describe("cooperative thread cache encoding", () => {
  it.effect("reads a stored record's sequence from its head in both formats", () =>
    Effect.gen(function* () {
      // Thread ids have no length cap, so the sequence can sit far into the record.
      const longId = ThreadId.make("a".repeat(1100));
      const projection = projectionWith(3);
      const long = {
        ...stored({ ...projection, thread: { ...projection.thread, id: longId } }),
        threadId: longId,
      };
      for (const format of ["full", "compact"] as const) {
        const encode = makeStoredThreadSnapshotEncoder({ format });
        for (const record of [stored(projection), long]) {
          const raw = Option.getOrThrow(yield* encode(record));
          expect(storedThreadIsOlderThan(raw, { snapshotSequence: 8 })).toBe(true);
          expect(storedThreadIsOlderThan(raw, { snapshotSequence: 7 })).toBe(false);
        }
        // The full page completes a first look of its own sequence, never a newer one.
        const record = stored(projection);
        const raw = Option.getOrThrow(
          yield* encode({ ...record, snapshot: { ...record.snapshot, firstLook: true } }),
        );
        expect(storedThreadIsOlderThan(raw, { snapshotSequence: 7 })).toBe(true);
        expect(storedThreadIsOlderThan(raw, { snapshotSequence: 6 })).toBe(false);
        expect(storedThreadIsOlderThan(raw, { snapshotSequence: 7, firstLook: true })).toBe(false);
        expect((yield* decodeStoredThreadSnapshot(raw)).snapshot.firstLook).toBe(true);
      }
      expect(storedThreadIsOlderThan(undefined, { snapshotSequence: 0 })).toBe(true);
      // A record whose sequence cannot be read is left for a reader to discard.
      expect(storedThreadIsOlderThan("{}", { snapshotSequence: 8 })).toBe(false);
    }),
  );

  it.effect("a cleared save no longer writes and does not drop the save that replaced it", () =>
    Effect.gen(function* () {
      const order = makeThreadCacheWriteOrder();
      const startSave = Effect.fn(function* (environment: string) {
        const started = yield* Deferred.make<() => boolean>();
        const finish = yield* Deferred.make<void>();
        const fiber = yield* order
          .save(environment, v2ThreadId, (isLatest) =>
            Deferred.succeed(started, isLatest).pipe(Effect.andThen(Deferred.await(finish))),
          )
          .pipe(Effect.forkChild);
        const isLatest = yield* Deferred.await(started);
        return {
          isLatest,
          end: Deferred.succeed(finish, undefined).pipe(Effect.andThen(Fiber.join(fiber))),
        };
      });
      const other = yield* startSave("other");
      const old = yield* startSave(environmentId);
      order.clearEnvironment(environmentId);
      expect(old.isLatest()).toBe(false);
      const current = yield* startSave(environmentId);
      yield* old.end;
      expect(current.isLatest()).toBe(true);
      order.removeThread(environmentId, v2ThreadId);
      expect(current.isLatest()).toBe(false);
      expect(other.isLatest()).toBe(true);
      yield* current.end;
      yield* other.end;
    }),
  );

  it.effect("matches the plain encoding across chunks, cold and after rows change", () =>
    Effect.gen(function* () {
      const encode = makeStoredThreadSnapshotEncoder({ format: "full" });
      const original = (projection: OrchestrationV2ThreadProjection) =>
        encodeOriginal({
          ...stored(projection),
          schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
        });
      const cold = projectionWith(70);
      expect(yield* encode(stored(cold))).toEqual(Option.some(yield* original(cold)));

      const [first, ...rest] = cold.turnItems;
      const replaced = { ...first!, message: "Edited" };
      const added = notice(70);
      const warm: OrchestrationV2ThreadProjection = {
        ...cold,
        turnItems: [replaced, ...rest, added],
        visibleTurnItems: [
          ...cold.visibleTurnItems.map((row) =>
            row.item === first ? { ...row, item: replaced } : row,
          ),
          {
            position: cold.visibleTurnItems.length,
            visibility: "local",
            sourceThreadId: v2ThreadId,
            sourceItemId: added.id,
            item: added,
          },
        ],
      };
      expect(yield* encode(stored(warm))).toEqual(Option.some(yield* original(warm)));
    }),
  );

  it.effect("keeps the markers for fetching full details in both cache formats", () =>
    Effect.gen(function* () {
      const projection = projectionWith(
        40,
        { ...itemBase(0), type: "reasoning", text: "Preview", textOmitted: true, streaming: false },
        {
          ...itemBase(1),
          type: "checkpoint",
          checkpointId: CheckpointId.make("checkpoint"),
          scopeId: CheckpointScopeId.make("scope"),
          files: [],
          filesTotal: { count: 3, additions: 7, deletions: 1 },
          filesOmitted: true,
        },
        {
          ...itemBase(2),
          type: "subagent",
          subagentId: NodeId.make("child"),
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: v2Projection.thread.providerInstanceId,
          childThreadId: null,
          prompt: "",
          promptOmitted: true,
          result: "Preview",
          resultOmitted: true,
        },
      );
      for (const format of ["full", "compact"] as const) {
        const encoded = yield* makeStoredThreadSnapshotEncoder({ format })(stored(projection));
        const decoded = yield* decodeStoredThreadSnapshot(Option.getOrThrow(encoded));
        expect(decoded.snapshot.projection).toEqual(projection);
      }
    }),
  );

  it.effect("writes versions that older clients discard", () =>
    Effect.gen(function* () {
      // Clients before deferred-turn folds read only 5 (full) and 6 (compact). They would open
      // a `deferredTurn` anchor as a work-only fold and hide its replies.
      const preDeferredTurnVersions = [5, 6];
      const projection = projectionWith(8);
      for (const format of ["full", "compact"] as const) {
        const payload = Option.getOrThrow(
          yield* makeStoredThreadSnapshotEncoder({ format })(stored(projection)),
        );
        const record = JSON.parse(payload) as { schemaVersion: number };
        expect(preDeferredTurnVersions).not.toContain(record.schemaVersion);
        // Their records hold no deferred-turn folds, so this client still reads them.
        const legacy = JSON.stringify({
          ...record,
          schemaVersion: format === "full" ? 5 : 6,
        });
        expect((yield* decodeStoredThreadSnapshot(legacy)).snapshot.projection).toEqual(projection);

        // Clients before first looks read these. They would drop the mark and resume from it.
        const { snapshot, ...ids } = stored(projection);
        const firstLook = Option.getOrThrow(
          yield* makeStoredThreadSnapshotEncoder({ format })({
            ...ids,
            snapshot: { ...snapshot, firstLook: true },
          }),
        );
        expect([5, 6, 7, 8]).toContain(record.schemaVersion);
        expect([5, 6, 7, 8]).not.toContain(JSON.parse(firstLook).schemaVersion);
      }
    }),
  );

  it.effect("drops cached items of unknown types but discards malformed known ones", () =>
    Effect.gen(function* () {
      const projection = withHiddenLocalItem(projectionWith(6));
      const raw = Option.getOrThrow(
        yield* makeStoredThreadSnapshotEncoder({ format: "compact" })(stored(projection)),
      );
      const record = JSON.parse(raw);
      const { turnItems, visibleTurnItems } = record.snapshot.projection;
      expect(turnItems.map((item: { type: string }) => item.type)).toEqual(["system_notice"]);
      const withRows = (turnItem: unknown, visibleItem: unknown) =>
        JSON.stringify({
          ...record,
          snapshot: {
            ...record.snapshot,
            projection: {
              ...record.snapshot.projection,
              turnItems: [...turnItems, turnItem],
              visibleTurnItems: [
                ...visibleTurnItems,
                { ...visibleTurnItems[0], position: 999, item: visibleItem },
              ],
            },
          },
        });
      const future = { type: "future_item" };
      const decoded = yield* decodeStoredThreadSnapshot(withRows(future, future));
      expect(decoded.snapshot.projection).toEqual(projection);
      const malformed = { ...turnItems[0], message: 5 };
      for (const raw of [withRows(malformed, future), withRows(future, malformed)]) {
        expect((yield* Effect.exit(decodeStoredThreadSnapshot(raw)))._tag).toBe("Failure");
      }
    }),
  );

  it.effect("encodes nothing once the rows exceed the budget, warm or cold", () =>
    Effect.gen(function* () {
      const small = stored(projectionWith(4));
      const large = stored(projectionWith(200));
      const limit = Option.getOrThrow(
        yield* makeStoredThreadSnapshotEncoder({ format: "full" })(small),
      ).length;
      for (const format of ["full", "compact"] as const) {
        const encode = makeStoredThreadSnapshotEncoder({ format, maxJsonLength: limit });
        expect(Option.isSome(yield* encode(small))).toBe(true);
        expect(Option.isNone(yield* encode(large))).toBe(true);
        expect(Option.isNone(yield* encode(large))).toBe(true);
      }
    }),
  );
});
