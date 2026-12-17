#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { grokPluginRelease } from "@t3tools/provider-cursor/federation/release";
import type { CursorDriver } from "@t3tools/provider-cursor/server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import * as CursorSdk from "@t3tools/provider-cursor/server/CursorSdk";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { loadProviderPlugins } from "../src/plugins/providerPlugins.ts";

export class GrokFederationCheckError extends Schema.TaggedError<GrokFederationCheckError>()(
  "GrokFederationCheckError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const testHostLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(
    Layer.succeed(CursorAgentSdk.CursorAgentSdkRunner, {
      open: Effect.fn("checkGrokFederation.openSdkSession")(() =>
        Effect.die("The federation check must not open an SDK session."),
      ),
      assertComplete: Effect.void,
    }),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(CursorSdk.CursorSdk, {
        load: () => {
          throw new Error("The federation check must not load the SDK.");
        },
        loadSqlite: () => {
          throw new Error("The federation check must not load the SDK SQLite store.");
        },
      }),
      Layer.succeed(HostProcess.Environment, {}),
    ),
  ),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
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
      HttpClient.make(() => Effect.die("The federation check must not call a provider API.")),
    ),
  ),
);

export const checkGrokFederation = Effect.fn("checkGrokFederation")(function* (entry: string) {
  const release = grokPluginRelease(entry, "/federation/grok/mf-manifest.json");
  const catalog = yield* loadProviderPlugins({
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  const driver = catalog.drivers.find(({ driverKind }) => driverKind === "cursor") as
    | typeof CursorDriver
    | undefined;
  if (driver === undefined || catalog.providerPlugins[0]?.available !== true) {
    return yield* new GrokFederationCheckError({
      detail: "The selected artifact did not contribute the Grok driver.",
    });
  }
  // oxlint-disable-next-line t3code/no-inline-schema-compile -- This schema arrives from the remote and is compiled once after loading.
  const config = yield* Schema.decodeEffect(driver.configSchema)(driver.defaultConfig());
  const host = yield* ProviderHost.ProviderHost;
  const hostReached = new Error("Federated Grok reached the host's ProviderHost service.");
  const outcome = yield* driver
    .create({
      instanceId: ProviderInstanceId.make("grok-federation-check"),
      displayName: "Federation check",
      enabled: false,
      environment: [],
      config,
    })
    .pipe(
      Effect.provideService(
        ProviderHost.ProviderHost,
        new Proxy(host, {
          get(target, property, receiver) {
            if (property === "paths") throw hostReached;
            return Reflect.get(target, property, receiver);
          },
        }),
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("The federation check must not spawn a CLI.")),
      ),
      Effect.exit,
    );
  if (!Exit.isFailure(outcome) || Cause.squash(outcome.cause) !== hostReached) {
    return yield* new GrokFederationCheckError({
      detail: "The driver did not resolve the host service.",
    });
  }
  yield* Console.log(
    "Federated Grok Build loaded through release selection and reached the host service.",
  );
});

const command = Command.make(
  "check-grok-federation",
  {
    entry: Flag.String("entry").pipe(
      Flag.withDescription("HTTP(S) URL of the built Node mf-manifest.json."),
    ),
  },
  ({ entry }) => checkGrokFederation(entry).pipe(Effect.scoped, Effect.provide(testHostLayer)),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
