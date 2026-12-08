import type { ProjectId, ServerSettings } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { ServerSettingsService } from "../serverSettings.ts";
import { RuntimeService } from "./RuntimeService.ts";

/**
 * Records that a person started a project's runtime, which lets T3 Code start it on its own from
 * then on. Only a person may give that, so nothing an agent can call imports this.
 */
export class RuntimeStartApprovalWrites extends Context.Service<
  RuntimeStartApprovalWrites,
  {
    /** Approves the runtime the project resolves to now, then starts it. */
    readonly start: RuntimeService["Service"]["start"];
  }
>()("t3/projectRuntimes/RuntimeStartApprovalWrites") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runtimes = yield* RuntimeService;
  const settings = yield* ServerSettingsService;

  const approve = Effect.fn("RuntimeStartApprovalWrites.approve")(function* (
    projectId: ProjectId,
    runtimeId: string,
  ) {
    const approvedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO runtime_start_approvals (project_id, runtime_id, approved_at)
      VALUES (${projectId}, ${runtimeId}, ${approvedAt})
      ON CONFLICT (project_id, runtime_id) DO UPDATE SET approved_at = excluded.approved_at
    `.pipe(Effect.orDie);
  });

  // A runtime removed and added again under the same id asks again.
  const withdrawRemoved = Effect.fn("RuntimeStartApprovalWrites.withdrawRemoved")(function* (
    current: ServerSettings,
  ) {
    const kept = Object.keys(current.runtimes ?? {});
    yield* (
      kept.length === 0
        ? sql`DELETE FROM runtime_start_approvals`
        : sql`DELETE FROM runtime_start_approvals WHERE runtime_id NOT IN ${sql.in(kept)}`
    ).pipe(Effect.ignoreCause({ log: true }));
  });

  yield* Effect.gen(function* () {
    const changes = yield* settings.subscribeChanges;
    yield* settings.ready;
    yield* withdrawRemoved(yield* settings.getSettings);
    yield* Stream.runForEach(changes, withdrawRemoved);
  }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  return RuntimeStartApprovalWrites.of({
    start: Effect.fn("RuntimeStartApprovalWrites.start")(function* (projectId) {
      const current = yield* runtimes.getProjectRuntime(projectId);
      if (current?.resolution.kind === "runtime") {
        yield* approve(projectId, current.resolution.runtimeId);
      }
      return yield* runtimes.start(projectId);
    }),
  });
});

export const layer = Layer.effect(RuntimeStartApprovalWrites, make);
