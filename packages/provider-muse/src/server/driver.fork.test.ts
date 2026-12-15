import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { MuseDriver } from "./driver.ts";

const requests: Array<string> = [];

const layerTest = TestProviderHost.layer({
  runBackgroundWork: false,
  settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: true },
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        requests.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ version: "1.0.4" }))),
        );
      }),
    ),
  ),
);

const refreshed = (enabled: boolean) =>
  Effect.gen(function* () {
    requests.length = 0;
    const instance = yield* MuseDriver.create({
      instanceId: ProviderInstanceId.make(enabled ? "muse-on" : "muse-off"),
      displayName: "Muse",
      enabled,
      environment: [{ name: "MUSE_CHANNEL", value: "muse-stable", sensitive: false }],
      config: { ...MuseDriver.defaultConfig(), binaryPath: process.execPath },
    });
    yield* instance.snapshot.refresh;
    return [...requests];
  });

it.layer(layerTest)("MuseDriver turned off", (it) => {
  it.effect("asks Meta for no version while Muse is off, though update checks are on", () =>
    Effect.gen(function* () {
      expect(yield* refreshed(false)).toEqual([]);
      expect(yield* refreshed(true)).toEqual([
        "https://api.meta.ai/muse-code/channels/muse-stable",
      ]);
    }),
  );
});
