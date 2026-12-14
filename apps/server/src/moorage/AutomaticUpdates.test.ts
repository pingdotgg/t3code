import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as AutomaticUpdates from "./AutomaticUpdates.ts";

it.effect("an agent that starts while the update is being prepared is not cut off", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const steps = yield* Queue.unbounded<"prepared" | "restarted">();
    let agentStartsDuringCheck = true;

    const layerSelfUpdate = Layer.succeed(
      ServerSelfUpdate.ServerSelfUpdate,
      ServerSelfUpdate.ServerSelfUpdate.of({
        update: Effect.fn(function* (input, reportProgress = () => Effect.void) {
          const result = { targetVersion: input.targetVersion, method: "boot-service" as const };
          if (input.stageOnly) return result;
          if (agentStartsDuringCheck) {
            agentStartsDuringCheck = false;
            yield* sql`
              INSERT INTO orchestration_v2_projection_runs
                (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
              VALUES ('run-1', 'thread-1', 1, 'codex', 'running', '2026-12-14T00:00:00.000Z', '{}')
            `.pipe(Effect.orDie);
          }
          yield* Queue.offer(steps, "prepared");
          yield* reportProgress("installing");
          yield* Queue.offer(steps, "restarted");
          return result;
        }),
        commitDesktopUpdate: () => Effect.never,
      }),
    );
    const layerLauncher = Layer.succeed(
      ServiceLauncherClient.ServiceLauncherClient,
      ServiceLauncherClient.ServiceLauncherClient.of({
        managed: true,
        protocol: 4,
        requestUpdate: () => Effect.never,
        prepareTrial: () => Effect.undefined,
      }),
    );
    const layerReleases = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json([{ tag_name: "v999.0.0", draft: false, assets: [] }]),
          ),
        ),
      ),
    );
    yield* Layer.build(
      AutomaticUpdates.layer.pipe(
        Layer.provide(Layer.mergeAll(layerSelfUpdate, layerLauncher, layerReleases)),
      ),
    );

    yield* TestClock.adjust("1 minute");
    expect(yield* Queue.take(steps)).toBe("prepared");
    yield* TestClock.adjust("5 minutes");
    expect(yield* Queue.size(steps)).toBe(0);

    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
    yield* TestClock.adjust("15 seconds");
    expect(yield* Queue.take(steps)).toBe("prepared");
    expect(yield* Queue.take(steps)).toBe("restarted");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        Settings.layerTest(),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-automatic-updates-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);
