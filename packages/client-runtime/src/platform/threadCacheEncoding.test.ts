import { describe, expect, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
} from "./threadCacheEncoding.ts";

const environmentId = EnvironmentId.make("environment-thread-cache");
const otherThreadId = ThreadId.make("thread-parent");
const encodeOriginal = Schema.encodeEffect(
  Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
);

const notice = (index: number, threadId = v2ThreadId) => ({
  id: TurnItemId.make(`notice-${threadId}-${index}`),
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
  type: "system_notice" as const,
  message: `Notice ${index}`,
});

// Inherited rows come first, as in a fork, then local rows whose items alias turnItems.
function projectionWith(count: number): OrchestrationV2ThreadProjection {
  const inherited = Array.from({ length: 5 }, (_, index) => notice(index, otherThreadId));
  const turnItems = Array.from({ length: count }, (_, index) => notice(index));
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

const stored = (projection: OrchestrationV2ThreadProjection) => ({
  environmentId,
  threadId: v2ThreadId,
  snapshot: { snapshotSequence: 7, projection, historyCursor: null, hasMoreHistory: false },
});

describe("cooperative thread cache encoding", () => {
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

  it.effect("round-trips the compact format", () =>
    Effect.gen(function* () {
      const projection = projectionWith(40);
      const encoded = yield* makeStoredThreadSnapshotEncoder({ format: "compact" })(
        stored(projection),
      );
      const decoded = yield* decodeStoredThreadSnapshot(Option.getOrThrow(encoded));
      expect(decoded.snapshot.projection).toEqual(projection);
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

  it.effect(
    "trusted thread fast-decode matches Effect Schema for full and compact caches and rejects malformed dates",
    () =>
      Effect.gen(function* () {
        const decodeFullSchema = Schema.decodeUnknownEffect(
          Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
        );
        const projection = projectionWith(25);
        const fullRaw = Option.getOrThrow(
          yield* makeStoredThreadSnapshotEncoder({ format: "full" })(stored(projection)),
        );
        const schemaDecoded = yield* decodeFullSchema(fullRaw);
        const fastDecoded = yield* decodeStoredThreadSnapshot(fullRaw);

        expect(fastDecoded.snapshot.projection).toEqual(schemaDecoded.snapshot.projection);
        expect(DateTime.isDateTime(fastDecoded.snapshot.projection.thread.createdAt)).toBe(true);
        expect(DateTime.isDateTime(fastDecoded.snapshot.projection.turnItems[0]!.startedAt)).toBe(
          true,
        );

        // Tampering with an ISO date falls back and fails cleanly instead of producing raw strings.
        const corrupted = fullRaw.replace(DateTime.formatIso(v2Now), "not-a-valid-date");
        expect(yield* Effect.isFailure(decodeStoredThreadSnapshot(corrupted))).toBe(true);
      }),
  );

  it.effect(
    "normalizes legacy notification sources and accepts synthetic fork rows on the fast-decode path",
    () =>
      Effect.gen(function* () {
        const decodeFullSchema = Schema.decodeUnknownEffect(
          Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
        );
        const childThreadId = ThreadId.make("thread-child");
        const subagentNotificationItem = {
          id: TurnItemId.make("notif-subagent"),
          threadId: v2ThreadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed" as const,
          title: null,
          startedAt: v2Now,
          completedAt: v2Now,
          updatedAt: v2Now,
          type: "notification" as const,
          source: { kind: "subagent" as const, childThreadId },
          outcome: "completed" as const,
          summary: "Subagent finished",
        };
        const commandNotificationItem = {
          ...subagentNotificationItem,
          id: TurnItemId.make("notif-command"),
          ordinal: 1,
          source: { kind: "command" as const },
          summary: "Command finished",
        };
        const syntheticForkItem = {
          id: TurnItemId.make("fork-marker"),
          threadId: v2ThreadId,
          runId: null,
          nodeId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "completed" as const,
          title: null,
          startedAt: v2Now,
          completedAt: v2Now,
          updatedAt: v2Now,
          type: "fork" as const,
          source: { type: "run" as const, threadId: otherThreadId, runId: RunId.make("run-1") },
          targetThreadId: v2ThreadId,
        };
        const projection: OrchestrationV2ThreadProjection = {
          ...v2Projection,
          messages: [
            {
              id: MessageId.make("msg-subagent"),
              threadId: v2ThreadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Subagent done",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: v2Now,
              updatedAt: v2Now,
              notification: {
                source: { kind: "subagent", childThreadId },
                outcome: "completed",
                summary: "Subagent finished",
              },
            },
            {
              id: MessageId.make("msg-command"),
              threadId: v2ThreadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Command done",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: v2Now,
              updatedAt: v2Now,
              notification: {
                source: { kind: "command" },
                outcome: "completed",
                summary: "Command finished",
              },
            },
          ],
          turnItems: [subagentNotificationItem, commandNotificationItem, syntheticForkItem],
          visibleTurnItems: [
            {
              position: 0,
              visibility: "synthetic",
              sourceThreadId: v2ThreadId,
              sourceItemId: syntheticForkItem.id,
              item: syntheticForkItem,
            },
            {
              position: 1,
              visibility: "local",
              sourceThreadId: v2ThreadId,
              sourceItemId: subagentNotificationItem.id,
              item: subagentNotificationItem,
            },
            {
              position: 2,
              visibility: "local",
              sourceThreadId: v2ThreadId,
              sourceItemId: commandNotificationItem.id,
              item: commandNotificationItem,
            },
          ],
        };

        for (const format of ["full", "compact"] as const) {
          const raw = Option.getOrThrow(
            yield* makeStoredThreadSnapshotEncoder({ format })(stored(projection)),
          );
          // Schema encodes subagent/command as legacy background_task/background_command on disk.
          expect(raw).toContain('"background_task"');
          expect(raw).toContain('"background_command"');

          using parseSpy = vi.spyOn(JSON, "parse");
          const decoded = yield* decodeStoredThreadSnapshot(raw);
          // Fast path parses JSON exactly once (no double-parse fallback to Effect Schema).
          expect(parseSpy).toHaveBeenCalledTimes(1);
          expect(decoded.snapshot.projection).toEqual(projection);
          if (format === "full") {
            const schemaDecoded = yield* decodeFullSchema(raw);
            expect(decoded.snapshot.projection).toEqual(schemaDecoded.snapshot.projection);
          }
        }
      }),
  );
});
