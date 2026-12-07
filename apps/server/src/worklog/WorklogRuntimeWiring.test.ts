import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  WorklogEntryId,
  type AgentWorklogEntry,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import Migration110Worklog from "../persistence/Migrations/110_Worklog.ts";
import * as WorklogRuntimeWiring from "./WorklogRuntimeWiring.ts";
import { WorklogService, layer as worklogServiceLayer } from "./WorklogService.ts";
import { layer as worklogStoreLayer, WorklogStore } from "./WorklogStore.ts";

const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });

function runUpdated(runId: string, completedAt: string | null): OrchestrationV2DomainEvent {
  const instanceId = ProviderInstanceId.make("codex");
  const requestedAt = DateTime.makeUnsafe("2026-11-22T08:00:00.000Z");
  return {
    id: EventId.make(`event-${runId}-${completedAt ?? "running"}`),
    type: "run.updated",
    threadId: ThreadId.make("thread-live"),
    occurredAt: requestedAt,
    payload: {
      id: RunId.make(runId),
      threadId: ThreadId.make("thread-live"),
      ordinal: PositiveInt.make(1),
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5-codex" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message-${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: completedAt === null ? "running" : "completed",
      requestedAt,
      startedAt: requestedAt,
      completedAt: completedAt === null ? null : DateTime.makeUnsafe(completedAt),
      checkpointId: null,
      contextHandoffId: null,
    },
  };
}

function peerEntry(id: string, startedAt: string, endedAt: string): AgentWorklogEntry {
  return {
    id: WorklogEntryId.make(id),
    source: "t3_run",
    environmentId: EnvironmentId.make("env-local"),
    projectId: ProjectId.make("proj-remote"),
    threadId: ThreadId.make(`thread-${id}`),
    runId: RunId.make(`run-${id}`),
    threadRole: "standard",
    provider: ProviderDriverKind.make("claudeAgent"),
    title: TrimmedNonEmptyString.make("Remote run"),
    status: "completed",
    startedAt,
    endedAt,
    durationMs: NonNegativeInt.make(3_600_000),
    turnCount: PositiveInt.make(1),
    stats: {
      changedFilesCount: NonNegativeInt.make(0),
      commandsCount: NonNegativeInt.make(0),
      inputTokens: NonNegativeInt.make(0),
      outputTokens: NonNegativeInt.make(0),
      cachedTokens: NonNegativeInt.make(0),
      estimatedCostUsd: 0,
    },
  };
}

describe("WorklogRuntimeWiring", () => {
  it.effect("records runs from live completion events, matching backfill's entry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* Migration110Worklog;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          'thread-live', 'proj-1', 'Live worklog thread', 'codex', 'agent', 'interactive',
          NULL, '2026-11-22T08:00:00.000Z', '2026-11-22T08:30:00.000Z', NULL, NULL, '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES
          ('run-done', 'thread-live', 1, 'codex', NULL, 'completed',
           '2026-11-22T08:00:00.000Z', '2026-11-22T08:20:00.000Z', '{}'),
          ('run-busy', 'thread-live', 2, 'codex', NULL, 'running',
           '2026-11-22T08:21:00.000Z', NULL, '{}')
      `;

      yield* WorklogRuntimeWiring.runWorklogEventSubscription({ environmentId: "env-local" }).pipe(
        Effect.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromIterable([
              runUpdated("run-busy", null),
              runUpdated("run-done", "2026-11-22T08:20:00.000Z"),
              runUpdated("run-done", "2026-11-22T08:20:00.000Z"),
            ]),
          }),
        ),
      );

      const store = yield* WorklogStore;
      const live = yield* store.queryEntries();
      assert.deepStrictEqual(
        live.map((entry) => `${entry.runId}|${entry.environmentId}|${entry.durationMs}`),
        [`run-done|env-local|${20 * 60_000}`],
      );

      const service = yield* WorklogService;
      yield* service.createIcalFeed({
        name: "Live history",
        rawToken: "live-history",
        gapToleranceMinutes: 0,
      });
      const liveIdentity = (ics: string) => {
        const event = ics
          .replace(/\r\n[ \t]/g, "")
          .split("BEGIN:VEVENT\r\n")
          .find((event) => event.includes("DTEND:20261122T082000Z"))!;
        return {
          summary: event.match(/^SUMMARY:(.*)\r$/m)![1],
          uid: event.match(/^UID:(.*)\r$/m)![1],
        };
      };
      const before = liveIdentity((yield* service.renderIcalFeedByToken("live-history")).icsText);
      assert.strictEqual(before.uid, "wl-run-run-done@t3.codes");
      // A client backfill may name this environment differently; it must update, not collide.
      yield* service.backfillFromOrchestrationV2({ environmentId: "env-real" });
      const after = liveIdentity((yield* service.renderIcalFeedByToken("live-history")).icsText);
      assert.deepStrictEqual(after, before);
      const afterBackfill = yield* store.queryEntries();
      assert.deepStrictEqual(afterBackfill.map((entry) => String(entry.runId)).toSorted(), [
        "run-busy",
        "run-done",
      ]);
    }).pipe(
      Effect.provide(
        worklogServiceLayer.pipe(
          Layer.provideMerge(worklogStoreLayer),
          Layer.provideMerge(sqliteLayer),
        ),
      ),
    ),
  );

  it.effect.each([
    "query",
    "subscription",
    "subscription with local",
    "subscription with backfilled peer environment",
    "merged subscription with backfilled peer environment",
    "raw query with backfilled peer environment",
    "merged query with backfilled peer environment",
  ] as const)(
    "merges linked environments' entries for %s, skipping a peer that does not answer",
    (operation) => {
      let linuxUnavailable = false;
      const calls: Array<{ readonly environmentId: string; readonly arguments: unknown }> = [];
      const call: PeerMcpClient.PeerMcpClient["Service"]["call"] = (input) => {
        calls.push({ environmentId: input.environmentId, arguments: input.arguments });
        assert.strictEqual(input.tool, WorklogRuntimeWiring.WORKLOG_PEER_TOOL);
        return input.environmentId !== "env-down" &&
          !(linuxUnavailable && input.environmentId === "env-linux")
          ? Effect.succeed({
              entries: [
                {
                  ...peerEntry("shared-1", "2026-11-22T09:00:00.000Z", "2026-11-22T09:30:00.000Z"),
                  title: TrimmedNonEmptyString.make(input.environmentId),
                },
                {
                  ...peerEntry("shared-1", "2026-11-22T09:00:00.000Z", "2026-11-22T10:00:00.000Z"),
                  title: TrimmedNonEmptyString.make(input.environmentId),
                },
              ],
            })
          : Effect.die("peer unreachable");
      };
      return Effect.gen(function* () {
        yield* Migration110Worklog;
        const service = yield* WorklogService;

        if (operation !== "query") {
          const hasLocal = operation !== "subscription";
          if (hasLocal) {
            const store = yield* WorklogStore;
            yield* store.upsertEntries([
              {
                ...peerEntry("shared-1", "2026-11-22T09:00:00.000Z", "2026-11-22T10:00:00.000Z"),
                environmentId: EnvironmentId.make(
                  operation.includes("backfilled peer environment") ? "env-linux" : "env-local",
                ),
                sourceKey: "local",
                title: "Local run",
              },
            ]);
          }
          if (operation.includes("query")) {
            const queried = yield* service.queryWorklog({
              mode: operation.startsWith("raw") ? "raw" : "merged",
              filter: { environmentIds: [EnvironmentId.make("env-linux")] },
            });
            assert.strictEqual(queried.entries.length, 2);
            assert.strictEqual(queried.blocks.length, 2);
            assert.strictEqual(new Set(queried.blocks.map((block) => block.id)).size, 2);
            assert.strictEqual(
              new Set(
                queried.dailySummaries.flatMap((day) => day.slices.map((slice) => slice.sliceId)),
              ).size,
              2,
            );
            return;
          }
          yield* service.createIcalFeed({
            name: "Peers",
            rawToken: "peers",
            gapToleranceMinutes: operation.startsWith("merged") ? 5 : 0,
            filter: {
              environmentIds: [
                EnvironmentId.make("env-local"),
                EnvironmentId.make("env-mac"),
                EnvironmentId.make("env-linux"),
                EnvironmentId.make("env-down"),
              ],
            },
          });
          const identities = (ics: string) =>
            Object.fromEntries(
              ics
                .replace(/\r\n[ \t]/g, "")
                .split("BEGIN:VEVENT\r\n")
                .slice(1)
                .map((event) => [
                  event.match(/^SUMMARY:(.*)\r$/m)![1],
                  event.match(/^UID:(.*)\r$/m)![1],
                ]),
            );
          const initial = identities((yield* service.renderIcalFeedByToken("peers")).icsText);
          assert.strictEqual(Object.keys(initial).length, hasLocal ? 3 : 2);
          assert.strictEqual(new Set(Object.values(initial)).size, hasLocal ? 3 : 2);
          // Captured by running the actual WorklogService, grouping, and iCal generator
          // from 5a129039b31ca077724688ee9cb03f4607f39fa3 against this same saved
          // feed (token `peers`, filter, mode, local DB rows, and peer responses).
          // Base deduplicated by entry ID: it emitted ONE event, not all three.
          const baseOutputs: Record<string, Record<string, string>> = {
            subscription: { "[cl] env-mac": "shared-1@t3.codes" },
            "subscription with local": { "[cl] Local run": "shared-1@t3.codes" },
            "subscription with backfilled peer environment": {
              "[cl] env-linux": "shared-1@t3.codes",
            },
            "merged subscription with backfilled peer environment": {
              "[cl] env-linux": "shared-1@t3.codes",
            },
          };
          const baseOutput = baseOutputs[operation]!;
          for (const [summary, uid] of Object.entries(initial)) {
            const previousOwner = Object.entries(baseOutput).find(([, oldUid]) => oldUid === uid);
            if (previousOwner) assert.strictEqual(summary, previousOwner[0]);
          }
          for (const summary of ["[cl] env-linux", "[cl] env-mac"]) {
            assert.match(initial[summary]!, /@env\.t3\.codes$/);
          }
          if (hasLocal) {
            assert.match(
              initial["[cl] Local run"]!,
              operation.includes("backfilled peer environment")
                ? /@local\.t3\.codes$/
                : /^shared-1@t3\.codes$/,
            );
          }

          linuxUnavailable = true;
          const unavailable = identities((yield* service.renderIcalFeedByToken("peers")).icsText);
          assert.deepStrictEqual(
            unavailable,
            Object.fromEntries(
              Object.entries(initial).filter(([summary]) => summary !== "[cl] env-linux"),
            ),
          );
          linuxUnavailable = false;
          const recovered = identities((yield* service.renderIcalFeedByToken("peers")).icsText);
          assert.deepStrictEqual(recovered, initial);
          return;
        }

        const queried = yield* service.queryWorklog({
          filter: {
            since: "2026-11-22T00:00:00.000Z",
            environmentIds: [
              EnvironmentId.make("env-mac"),
              EnvironmentId.make("env-linux"),
              EnvironmentId.make("env-down"),
            ],
          },
        });

        assert.deepStrictEqual(
          queried.entries.map((entry) => [entry.id, entry.environmentId, entry.endedAt]).toSorted(),
          [
            ["shared-1", "env-linux", "2026-11-22T10:00:00.000Z"],
            ["shared-1", "env-mac", "2026-11-22T10:00:00.000Z"],
          ],
        );
        assert.deepStrictEqual(calls.map((c) => c.environmentId).toSorted(), [
          "env-down",
          "env-linux",
          "env-mac",
        ]);
        assert.deepStrictEqual(calls[0]?.arguments, {
          filter: { since: "2026-11-22T00:00:00.000Z", environmentIds: undefined },
        });
      }).pipe(
        Effect.provide(
          WorklogRuntimeWiring.layerWithPeers().pipe(
            Layer.provideMerge(worklogStoreLayer),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(PeerLinks.PeerLinks)({
                  enabled: Effect.succeed(true),
                  names: Effect.succeed([
                    { environmentId: EnvironmentId.make("env-mac"), label: "Mac" },
                    { environmentId: EnvironmentId.make("env-linux"), label: "Linux" },
                    { environmentId: EnvironmentId.make("env-down"), label: "Down" },
                    { environmentId: EnvironmentId.make("env-filtered"), label: "Filtered out" },
                  ]),
                }),
                Layer.mock(PeerMcpClient.PeerMcpClient)({ call }),
              ),
            ),
            Layer.provideMerge(sqliteLayer),
          ),
        ),
      );
    },
  );
});
