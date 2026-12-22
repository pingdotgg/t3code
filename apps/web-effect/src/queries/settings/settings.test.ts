import { ProjectId, ScheduledTaskId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Query } from "effect/ui";

import { makePlayApp } from "../../../testkit/PlayApp.ts";
import { SettingsDataApi } from "../../services/SettingsDataApi.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { GetProcessDiagnostics } from "./GetProcessDiagnostics.ts";
import { GetProviderModels } from "./GetProviderModels.ts";
import { GetResourceHistory } from "./GetResourceHistory.ts";
import { GetResourceTelemetryHistory } from "./GetResourceTelemetryHistory.ts";
import { GetTraceDiagnostics } from "./GetTraceDiagnostics.ts";
import { GetWebhookDeliveries } from "./GetWebhookDeliveries.ts";
import { SearchSettingsThreads } from "./SearchSettingsThreads.ts";

const environmentId = LOCAL_ENVIRONMENT_ID;
const task = { environmentId, taskId: ScheduledTaskId.make("task-1") };

const withQueries = <ROut, E, RIn>(queries: Layer.Layer<ROut, E, RIn>) =>
  Layer.mergeAll(queries, Query.layer()).pipe(Layer.provideMerge(makePlayApp()));

// Each query answers what its service method answers, routed to the environment it names.

it.effect("GetProcessDiagnostics reads the process tree", () =>
  Effect.gen(function* () {
    const api = yield* SettingsDataApi;
    assert.deepStrictEqual(
      yield* GetProcessDiagnostics.get({ environmentId }),
      yield* api.processDiagnostics,
    );
  }).pipe(Effect.provide(withQueries(GetProcessDiagnostics.layer))),
);

it.effect("GetTraceDiagnostics reads the trace summary", () =>
  Effect.gen(function* () {
    const api = yield* SettingsDataApi;
    assert.deepStrictEqual(
      yield* GetTraceDiagnostics.get({ environmentId }),
      yield* api.traceDiagnostics,
    );
  }).pipe(Effect.provide(withQueries(GetTraceDiagnostics.layer))),
);

it.effect("GetResourceHistory reads the window it is asked for", () =>
  Effect.gen(function* () {
    const history = yield* GetResourceHistory.get({
      environmentId,
      windowMs: 60_000,
      bucketMs: 10_000,
    });
    const api = yield* SettingsDataApi;
    assert.deepStrictEqual(
      history,
      yield* api.resourceHistory({ windowMs: 60_000, bucketMs: 10_000 }),
    );
  }).pipe(Effect.provide(withQueries(GetResourceHistory.layer))),
);

it.effect("GetResourceTelemetryHistory reads the range it is asked for", () =>
  Effect.gen(function* () {
    const history = yield* GetResourceTelemetryHistory.get({
      environmentId,
      range: { windowMs: 60_000, bucketMs: 20_000 },
    });
    assert.strictEqual(history.windowMs, 60_000);
    assert.strictEqual(history.bucketMs, 20_000);
  }).pipe(Effect.provide(withQueries(GetResourceTelemetryHistory.layer))),
);

it.effect("GetProviderModels reads the enabled models", () =>
  Effect.gen(function* () {
    const api = yield* SettingsDataApi;
    assert.deepStrictEqual(
      yield* GetProviderModels.get({ environmentId }),
      yield* api.providerModels,
    );
  }).pipe(Effect.provide(withQueries(GetProviderModels.layer))),
);

it.effect("GetWebhookDeliveries reads a task's deliveries", () =>
  Effect.gen(function* () {
    const api = yield* SettingsDataApi;
    assert.deepStrictEqual(
      yield* GetWebhookDeliveries.get({ environmentId, task }),
      yield* api.webhookDeliveries(task),
    );
  }).pipe(Effect.provide(withQueries(GetWebhookDeliveries.layer))),
);

it.effect("SearchSettingsThreads searches the environment's threads", () =>
  Effect.gen(function* () {
    const api = yield* SettingsDataApi;
    const input = { query: "effect", projectId: ProjectId.make("proj-1") };
    assert.deepStrictEqual(
      yield* SearchSettingsThreads.get({ environmentId, ...input }),
      yield* api.searchThreads(input),
    );
  }).pipe(Effect.provide(withQueries(SearchSettingsThreads.layer))),
);
