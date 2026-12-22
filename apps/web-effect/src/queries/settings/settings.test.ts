import { ProjectId, ScheduledTaskId, ScheduledTaskWebhookDeliveryId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Query } from "effect/ui";

import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { SettingsCoreApi } from "../../services/SettingsCoreApi.ts";
import { SettingsDataApi } from "../../services/SettingsDataApi.ts";
import * as T3ServerFixtures from "../../services/T3Server.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { GetCloudSpeechKeys } from "./GetCloudSpeechKeys.ts";
import { GetCloudSpeechModels } from "./GetCloudSpeechModels.ts";
import { GetLicenses } from "./GetLicenses.ts";
import { GetManagedTunnel } from "./GetManagedTunnel.ts";
import { GetProcessDiagnostics } from "./GetProcessDiagnostics.ts";
import { GetProjectFileScripts } from "./GetProjectFileScripts.ts";
import { GetProviderModels } from "./GetProviderModels.ts";
import { GetResourceHistory } from "./GetResourceHistory.ts";
import { GetResourceTelemetryHistory } from "./GetResourceTelemetryHistory.ts";
import { GetSpeechCatalog } from "./GetSpeechCatalog.ts";
import { GetTraceDiagnostics } from "./GetTraceDiagnostics.ts";
import { GetWebhookDeliveries } from "./GetWebhookDeliveries.ts";
import { GetWebhookDelivery } from "./GetWebhookDelivery.ts";
import { SearchSettingsThreads } from "./SearchSettingsThreads.ts";

const environmentId = LOCAL_ENVIRONMENT_ID;
const task = { environmentId, taskId: ScheduledTaskId.make("task-1") };

const withQueries = <ROut, E, RIn>(queries: Layer.Layer<ROut, E, RIn>) =>
  Layer.mergeAll(queries, Query.layer()).pipe(
    Layer.provideMerge(LayersFixtures.layerMemory),
    Layer.provideMerge(T3ServerFixtures.makeMemory()),
  );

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

it.effect("GetWebhookDelivery reads one delivery", () =>
  Effect.gen(function* () {
    const delivery = yield* GetWebhookDelivery.get({
      environmentId,
      task,
      deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery-1"),
    });
    assert.strictEqual(delivery.id, "delivery-1");
  }).pipe(Effect.provide(withQueries(GetWebhookDelivery.layer))),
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

it.effect("GetProjectFileScripts reads the checkout's scripts", () =>
  Effect.gen(function* () {
    const scripts = yield* GetProjectFileScripts.get({
      environmentId,
      cwd: "/workspace/codething-mvp",
    });
    assert.strictEqual(scripts.status, "valid");
  }).pipe(Effect.provide(withQueries(GetProjectFileScripts.layer))),
);

it.effect("GetLicenses reads the bundled manifest", () =>
  Effect.gen(function* () {
    const settings = yield* SettingsCoreApi;
    assert.deepStrictEqual(yield* GetLicenses.get({}), yield* settings.licenses);
  }).pipe(Effect.provide(withQueries(GetLicenses.layer))),
);

it.effect("GetSpeechCatalog reads the speech models", () =>
  Effect.gen(function* () {
    const settings = yield* SettingsCoreApi;
    assert.deepStrictEqual(
      yield* GetSpeechCatalog.get({ environmentId }),
      yield* settings.speechCatalog(environmentId),
    );
  }).pipe(Effect.provide(withQueries(GetSpeechCatalog.layer))),
);

it.effect("GetCloudSpeechKeys reads which providers have a key", () =>
  Effect.gen(function* () {
    const settings = yield* SettingsCoreApi;
    const args = { environmentId };
    assert.deepStrictEqual(
      yield* GetCloudSpeechKeys.get(args),
      yield* settings.cloudSpeechKeys(args.environmentId),
    );
  }).pipe(Effect.provide(withQueries(GetCloudSpeechKeys.layer))),
);

it.effect("GetCloudSpeechModels reads OpenRouter's transcription models", () =>
  Effect.gen(function* () {
    const settings = yield* SettingsCoreApi;
    const args = { environmentId };
    assert.deepStrictEqual(
      yield* GetCloudSpeechModels.get(args),
      yield* settings.cloudSpeechModels(args.environmentId),
    );
  }).pipe(Effect.provide(withQueries(GetCloudSpeechModels.layer))),
);

it.effect("GetManagedTunnel fails with a typed error without T3 Connect", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(GetManagedTunnel.get({ environmentId }));
    assert.strictEqual(error._tag, "CloudLinkError");
  }).pipe(Effect.provide(withQueries(GetManagedTunnel.layer))),
);
