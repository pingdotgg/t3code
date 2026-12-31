import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageReadError } from "@t3tools/contracts/usage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as WrappedService from "./WrappedService.ts";

// Settings list `work` under Pi now. The prompts below were sent while it was another provider's.
const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("work"),
  driver: ProviderDriverKind.make("pi"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const layer = WrappedService.layer.pipe(
  Layer.provide(
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
        ProviderRegistry.ProviderRegistry.of({
          ...empty,
          getProviders: Effect.succeed([provider]),
        }),
      ),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
  ),
  Layer.provide(
    Layer.succeed(
      UsageService.UsageService,
      UsageService.UsageService.of({
        // No prices, as on a machine that could not load them: the year has no spend.
        readSummary: () =>
          Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "No usage here." })),
        refreshRates: Effect.succeed({
          status: "unavailable",
          source: "test",
          fetchedAt: null,
          knownModels: 0,
        }),
        readRates: Effect.succeed(null),
      }),
    ),
  ),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provideMerge(Sqlite.layerMemory),
);

it.layer(layer)("WrappedService", (it) => {
  it.effect("counts a prompt under the provider that ran it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-09-01T00:00:00.000Z";
      const thread = (id: string, instanceId: string, model: string) => sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
          interaction_mode, created_at, updated_at, payload_json
        ) VALUES (
          ${id}, 'project', 'Thread', ${instanceId}, ${instanceId}, 'full-access', 'default',
          ${at}, ${at}, ${JSON.stringify({ modelSelection: { instanceId, model } })}
        )
      `;
      const prompt = (id: string, threadId: string, runId: string | null) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          ${id}, ${threadId}, ${runId}, 'user', 0, ${at}, ${at},
          ${JSON.stringify({ createdBy: "user", text: "hello" })}
        )
      `;
      yield* thread("migrated-default", "opencode", "opencode/muse-spark-1.3-contributor-free");
      yield* prompt("a", "migrated-default", null);
      yield* thread("migrated-custom", "work", "gpt-5.5");
      yield* prompt("b", "migrated-custom", null);
      yield* thread("ran", "work", "claude-opus-5-5");
      yield* prompt("c", "ran", "run");
      yield* thread("ran-unlisted", "work", "work/claude-private");
      yield* prompt("d", "ran-unlisted", "run-unlisted");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id, status,
          requested_at, payload_json
        ) VALUES (
          'run', 'ran', 1, 'work', 'work', 'provider-thread', 'completed', ${at},
          ${JSON.stringify({ modelSelection: { instanceId: "work", model: "claude-opus-5-5" } })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id, status,
          requested_at, payload_json
        ) VALUES (
          'run-unlisted', 'ran-unlisted', 1, 'work', 'work', 'provider-thread', 'completed', ${at},
          ${JSON.stringify({ modelSelection: { instanceId: "work", model: "work/claude-private" } })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, driver, provider_instance_id, status,
          updated_at, payload_json
        ) VALUES ('provider-thread', 'ran', 'work', 'opencode', 'work', 'idle', ${at}, '{}')
      `;

      const history = yield* (yield* WrappedService.WrappedService).read();
      assert.deepStrictEqual(
        Object.fromEntries(
          history.prompts.map(({ t, f, m, mf }) => [
            history.threads[t],
            // Spend goes by who made the model: a listed one's own family, or `mf`.
            [f, m === undefined ? mf : history.models[m]?.family],
          ]),
        ),
        {
          "migrated-default": ["opencode", "muse"],
          "migrated-custom": ["codex", undefined],
          ran: ["opencode", "claude"],
          "ran-unlisted": ["opencode", "claude"],
        },
      );
    }),
  );
});
