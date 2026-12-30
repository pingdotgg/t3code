import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as TailscaleIdentityAuth from "./TailscaleIdentityAuth.ts";

const makeTestEnv = (
  settingsOverrides: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0],
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ts-auth-" });
    const configLayer = ServerConfig.ServerConfig.layerTest(dir, dir);
    const settingsLayer = ServerSettings.ServerSettingsService.layerTest(settingsOverrides);
    const baseLayer = Layer.mergeAll(
      configLayer,
      settingsLayer,
      SqlitePersistence.layerMemory,
      ManagedPolicy.layer,
    ).pipe(Layer.provideMerge(NodePlatformCrypto.layer));
    const envAndSecrets = ServerEnvironment.layer.pipe(
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(baseLayer),
    );
    const authLayer = EnvironmentAuth.layer.pipe(Layer.provideMerge(envAndSecrets));
    return TailscaleIdentityAuth.layer.pipe(Layer.provideMerge(authLayer));
  });

const BODY = new TextEncoder().encode(
  JSON.stringify({ clientProofKeyThumbprint: "thumbprint-test-key-1" }),
);

describe("TailscaleIdentityAuth", () => {
  it.effect(
    "issues a user-scoped credential for an authorized loopback Tailscale Serve request",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const layer = yield* makeTestEnv({
            sharedEnvironment: true,
            sharedEnvironmentTailscaleAuth: true,
            sharedEnvironmentAllowedEmails: [
              "braden.jensen@trulyfreehome.com",
              "michael.holloway@trulyfreehome.com",
            ],
          });
          yield* Effect.gen(function* () {
            const tsAuth = yield* TailscaleIdentityAuth.TailscaleIdentityAuth;
            const res = yield* tsAuth.connect({
              remoteAddress: "127.0.0.1",
              headers: {
                "tailscale-user-login": "Michael.Holloway@trulyfreehome.com",
                "tailscale-user-name": "Michael Holloway",
                "x-forwarded-for": "100.90.10.5",
              },
              body: BODY,
            });
            assert.equal(res.email, "michael.holloway@trulyfreehome.com");
            assert.isTrue(res.credential.length > 10);
          }).pipe(Effect.provide(layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects non-loopback peers, Team Relay proxied requests, and unauthorized emails",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const layer = yield* makeTestEnv({
            sharedEnvironment: true,
            sharedEnvironmentTailscaleAuth: true,
            sharedEnvironmentAllowedEmails: ["braden.jensen@trulyfreehome.com"],
          });
          yield* Effect.gen(function* () {
            const tsAuth = yield* TailscaleIdentityAuth.TailscaleIdentityAuth;

            const nonLoopback = yield* Effect.flip(
              tsAuth.connect({
                remoteAddress: "100.90.10.5",
                headers: { "tailscale-user-login": "braden.jensen@trulyfreehome.com" },
                body: BODY,
              }),
            );
            assert.equal(nonLoopback._tag, "TailscaleIdentityRefusedError");
            if (nonLoopback._tag === "TailscaleIdentityRefusedError") {
              assert.equal(nonLoopback.reason, "not-loopback");
            }

            const proxied = yield* Effect.flip(
              tsAuth.connect({
                remoteAddress: "127.0.0.1",
                headers: {
                  "tailscale-user-login": "braden.jensen@trulyfreehome.com",
                  "x-forwarded-prefix": "/tunnel/e/abc",
                },
                body: BODY,
              }),
            );
            assert.equal(proxied._tag, "TailscaleIdentityRefusedError");
            if (proxied._tag === "TailscaleIdentityRefusedError") {
              assert.equal(proxied.reason, "proxied");
            }

            const unauthorized = yield* Effect.flip(
              tsAuth.connect({
                remoteAddress: "127.0.0.1",
                headers: { "tailscale-user-login": "porsche.pascoe@trulyfreehome.com" },
                body: BODY,
              }),
            );
            assert.equal(unauthorized._tag, "TailscaleIdentityRefusedError");
            if (unauthorized._tag === "TailscaleIdentityRefusedError") {
              assert.equal(unauthorized.reason, "not-allowed");
            }
          }).pipe(Effect.provide(layer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
