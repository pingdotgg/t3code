import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { PublicAccessSettings } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PublicAccess from "./PublicAccess.ts";

const layerFor = (
  publicAccess: PublicAccessSettings,
  policy?: Parameters<typeof ManagedPolicy.layerTest>[0],
) =>
  PublicAccess.layer.pipe(
    Layer.provide(ServerSettings.ServerSettingsService.layerTest({ publicAccess })),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-public-access-test-" })),
    Layer.provideMerge(NodeServices.layer),
  );

it.effect("uses the manual URL as the effective URL", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    assert.deepEqual(yield* publicAccess.resolveUrl, Option.some("https://hooks.example.com"));
    assert.deepEqual((yield* publicAccess.status).tunnel, { state: "off" });
  }).pipe(Effect.provide(layerFor({ url: "https://hooks.example.com/" }))),
);

it.effect("has no URL when none is set or the stored one is invalid", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    assert.isTrue(Option.isNone(yield* publicAccess.resolveUrl));
  }).pipe(Effect.provide(layerFor({ url: "https://hooks.example.com/path" }))),
);

it.effect("has no URL while a configured tunnel is not running", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    assert.isTrue(Option.isNone(yield* publicAccess.resolveUrl));
  }).pipe(
    Effect.provide(layerFor({ url: "https://hooks.example.com", tunnel: { provider: "zrok" } })),
  ),
);

it.effect("refuses a public URL when the managed policy turns public access off", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    const status = yield* publicAccess.status;
    assert.equal(status.refusedBy, "Acme");
    assert.isUndefined(status.effectiveUrl);
    const refused = yield* publicAccess.set({ url: "https://hooks.example.com" }).pipe(Effect.flip);
    assert.equal(refused._tag, "ManagedPolicyRefusedError");
  }).pipe(
    Effect.provide(
      layerFor(
        { url: "https://hooks.example.com" },
        { schemaVersion: 1, organization: "Acme", limits: { connect: false } },
      ),
    ),
  ),
);
