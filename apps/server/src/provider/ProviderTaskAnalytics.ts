/**
 * Collects each provider instance's own record of its tasks and names the T3 thread behind a
 * task where one runs it. Read-only: an instance that cannot report is listed as unavailable.
 */
import {
  ThreadId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderTaskAnalytics as ProviderTaskAnalyticsResult,
  type ProviderTaskAnalyticsReport,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

/** Exporting a long history takes a while; a stuck provider must not hold the page forever. */
const READ_TIMEOUT = "90 seconds";

export class ProviderTaskAnalytics extends Context.Service<
  ProviderTaskAnalytics,
  {
    /** One report per enabled instance that keeps task records. */
    readonly read: Effect.Effect<ProviderTaskAnalyticsResult>;
  }
>()("t3/provider/ProviderTaskAnalytics") {}

const make = Effect.gen(function* () {
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sql = yield* SqlClient.SqlClient;

  /** The T3 thread of each native session this instance runs, newest thread first. */
  const threadsByNativeId = Effect.fn("ProviderTaskAnalytics.threadsByNativeId")(function* (
    driver: ProviderDriverKind,
    instanceId: ProviderInstanceId,
  ) {
    const rows = yield* sql<{ readonly thread_id: string; readonly native_id: string | null }>`
      SELECT provider.thread_id,
        CASE
          WHEN json_valid(provider.payload_json)
            THEN json_extract(provider.payload_json, '$.nativeThreadRef.nativeId')
        END AS native_id
      FROM orchestration_v2_projection_provider_threads AS provider
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = provider.thread_id
      WHERE provider.driver = ${driver}
        AND provider.provider_instance_id = ${instanceId}
        AND thread.deleted_at IS NULL
      ORDER BY thread.updated_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      // Without the lookup the report still stands; its tasks just name no thread.
      Effect.orElseSucceed(() => []),
    );
    const threads = new Map<string, ThreadId>();
    for (const row of rows) {
      if (row.native_id !== null && !threads.has(row.native_id)) {
        threads.set(row.native_id, ThreadId.make(row.thread_id));
      }
    }
    return threads;
  });

  const report = Effect.fn("ProviderTaskAnalytics.report")(function* (
    instance: ProviderInstance,
    taskAnalytics: NonNullable<ProviderInstance["taskAnalytics"]>,
  ) {
    const identity = {
      instanceId: instance.instanceId,
      driver: instance.driverKind,
      displayName: instance.displayName ?? instance.driverKind,
      generatedAt: DateTime.toEpochMillis(yield* DateTime.now),
    };
    const unavailable = (message: string): ProviderTaskAnalyticsReport => ({
      ...identity,
      costUnit: "",
      omittedTasks: 0,
      tasks: [],
      spend: [],
      tools: [],
      unavailable: message,
    });
    const snapshot = yield* taskAnalytics.pipe(Effect.timeoutOption(READ_TIMEOUT), Effect.result);
    if (snapshot._tag === "Failure") return unavailable(snapshot.failure.detail);
    if (snapshot.success._tag === "None") {
      return unavailable("Reading the provider's task records took too long.");
    }
    const threads = yield* threadsByNativeId(instance.driverKind, instance.instanceId);
    return {
      ...identity,
      ...snapshot.success.value,
      tasks: snapshot.success.value.tasks.map((task) => {
        const threadId = threads.get(task.id);
        return threadId === undefined ? task : { ...task, threadId };
      }),
    } satisfies ProviderTaskAnalyticsReport;
  });

  const read = Effect.fn("ProviderTaskAnalytics.read")(function* () {
    const instances = yield* providerInstances.listInstances;
    const reports = yield* Effect.forEach(
      instances.flatMap((instance) =>
        instance.enabled && instance.taskAnalytics !== undefined
          ? [report(instance, instance.taskAnalytics)]
          : [],
      ),
      (effect) => effect,
      { concurrency: "unbounded" },
    );
    return { reports };
  });

  return ProviderTaskAnalytics.of({ read: read() });
});

export const layer = Layer.effect(ProviderTaskAnalytics, make);
