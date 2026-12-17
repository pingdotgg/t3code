import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import {
  BUILT_IN_PROVIDER_PLUGIN_ID,
  type ProviderOwnership,
  type ProviderPluginRelease,
  type ProviderPluginSelection,
} from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import { CursorDriver } from "@t3tools/provider-cursor/server";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { BUILT_IN_DRIVERS, BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";
import { loadProviderPlugins } from "./providerPlugins.ts";

const fixtureKind = ProviderDriverKind.make("fixtureProvider");
const fixtureDriver = {
  ...CursorDriver,
  driverKind: fixtureKind,
  metadata: { ...CursorDriver.metadata, displayName: "Fixture provider" },
};
const driverKinds = BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind);
const usageKinds = BUILT_IN_USAGE_DRIVERS.map(({ driverKind }) => driverKind);
const entry = "https://plugins.example.test/fixture/v1/mf-manifest.json";

const release = (overrides: Partial<ProviderPluginRelease> = {}): ProviderPluginRelease => ({
  format: 1,
  pluginId: "example/provider",
  releaseId: "fixture-v1",
  ...providerHostCompatibility,
  providers: [{ localId: "fixture", driverKind: fixtureKind, driverOrder: 50 }],
  artifacts: {
    node: { entry, expose: "./provider" },
    web: { entry: "/federation/fixture/v1/mf-manifest.json", expose: "./provider" },
  },
  ...overrides,
});

const selection = (...releases: ReadonlyArray<ProviderPluginRelease>): ProviderPluginSelection => ({
  format: 1,
  plugins: releases.map((selected) => ({ enabled: true, release: selected })),
});

const remote = (
  selected: ProviderPluginRelease,
  providers: ReadonlyArray<{
    readonly localId: string;
    readonly driverKind: ProviderDriverKind;
    readonly driver: unknown;
  }> = [{ localId: "fixture", driverKind: fixtureKind, driver: fixtureDriver }],
) => ({
  providerPlugin: {
    pluginId: selected.pluginId,
    releaseId: selected.releaseId,
    hostApiVersion: selected.hostApiVersion,
    target: "node",
    providers,
  },
});

describe("provider plugin loading", () => {
  it.effect(
    "adds a new provider through its declared contribution and preserves built-in order",
    () =>
      Effect.gen(function* () {
        const selected = release();
        const catalog = yield* loadProviderPlugins(selection(selected), () =>
          Promise.resolve(remote(selected)),
        );
        expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual([
          ...driverKinds,
          "fixtureProvider",
        ]);
        expect(catalog.drivers.at(-1)?.metadata.displayName).toBe("Fixture provider");
        expect(catalog.usageDrivers.map(({ driverKind }) => driverKind)).toEqual(usageKinds);
        expect(catalog.providerPlugins).toEqual([
          {
            pluginId: selected.pluginId,
            releaseId: selected.releaseId,
            hostApiVersion: selected.hostApiVersion,
            driverKinds: [fixtureKind],
            available: true,
          },
        ]);
        expect(catalog.owners).toContainEqual({
          pluginId: selected.pluginId,
          localId: "fixture",
          driverKind: fixtureKind,
          secretFields: [],
        });
      }),
  );

  it.effect.each<[string, string]>([
    ["127.0.0.1", "http://127.0.0.1:3111/fixture/v1/mf-manifest.json"],
    ["localhost", "http://localhost:3111/fixture/v1/mf-manifest.json"],
    ["[::1]", "http://[::1]:3111/fixture/v1/mf-manifest.json"],
  ])("loads a plain HTTP manifest from loopback at %s", ([, loopbackEntry]) =>
    Effect.gen(function* () {
      const selected = release({
        artifacts: {
          ...release().artifacts,
          node: { entry: loopbackEntry, expose: "./provider" },
        },
      });
      const catalog = yield* loadProviderPlugins(selection(selected), () =>
        Promise.resolve(remote(selected)),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toContain("fixtureProvider");
      expect(catalog.providerPlugins[0]?.available).toBe(true);
    }),
  );

  it.effect.each([
    ["provider API", release({ hostApiVersion: "0.0.0" })],
    ["Effect version", release({ effectVersion: "0.0.0" })],
    [
      "unsupported protocol",
      release({
        artifacts: {
          ...release().artifacts,
          node: { entry: "file:///provider.js", expose: "./provider" },
        },
      }),
    ],
    [
      "credential-bearing URL",
      release({
        artifacts: {
          ...release().artifacts,
          node: {
            entry: "https://user:password@example.test/mf-manifest.json",
            expose: "./provider",
          },
        },
      }),
    ],
    [
      "public HTTP manifest",
      release({
        artifacts: {
          ...release().artifacts,
          node: { entry: "http://plugins.example.test/mf-manifest.json", expose: "./provider" },
        },
      }),
    ],
    [
      "private-network HTTP manifest",
      release({
        artifacts: {
          ...release().artifacts,
          node: { entry: "http://192.168.1.20:3111/mf-manifest.json", expose: "./provider" },
        },
      }),
    ],
  ] as const)("rejects incompatible %s before executing the remote", ([, selected]) =>
    Effect.gen(function* () {
      let loaded = false;
      const catalog = yield* loadProviderPlugins(selection(selected), () => {
        loaded = true;
        return Promise.resolve(remote(selected));
      });
      expect(loaded).toBe(false);
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );

  it.effect.each([
    ["missing export", {}],
    [
      "wrong release",
      { providerPlugin: { ...remote(release()).providerPlugin, releaseId: "different-release" } },
    ],
    [
      "missing factory",
      remote(release(), [
        {
          localId: "fixture",
          driverKind: fixtureKind,
          driver: { ...fixtureDriver, create: undefined },
        },
      ]),
    ],
    [
      "invalid config schema",
      remote(release(), [
        {
          localId: "fixture",
          driverKind: fixtureKind,
          driver: { ...fixtureDriver, configSchema: {} },
        },
      ]),
    ],
    [
      "unsupported usage identity",
      remote(release(), [
        {
          localId: "fixture",
          driverKind: fixtureKind,
          driver: {
            ...fixtureDriver,
            usage: { ...CursorDriver.usage, provider: "undeclared-usage-provider" },
          },
        },
      ]),
    ],
  ] as const)("marks a %s remote unavailable and keeps other providers usable", ([, module]) =>
    Effect.gen(function* () {
      const catalog = yield* loadProviderPlugins(selection(release()), () =>
        Promise.resolve(module),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map(({ driverKind }) => driverKind)).toEqual(usageKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );

  it.effect("validates default configuration before publishing the contribution", () =>
    Effect.gen(function* () {
      const selected = release();
      const invalid = {
        ...fixtureDriver,
        configSchema: Schema.Struct({ requiredValue: Schema.String }),
        defaultConfig: () => ({ requiredValue: 42 }),
      };
      const catalog = yield* loadProviderPlugins(selection(selected), () =>
        Promise.resolve(
          remote(selected, [{ localId: "fixture", driverKind: fixtureKind, driver: invalid }]),
        ),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );

  it.effect("rejects duplicate ownership before any remote executes", () =>
    Effect.gen(function* () {
      let loaded = false;
      const outcome = yield* loadProviderPlugins(
        selection(release(), release({ pluginId: "other/provider" })),
        () => {
          loaded = true;
          return Promise.resolve(remote(release()));
        },
      ).pipe(Effect.result);
      expect(loaded).toBe(false);
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ProviderPluginError", stage: "selection" },
      });
    }),
  );

  it.effect("reserves retained ownership before loading a different plugin", () =>
    Effect.gen(function* () {
      const retained: ReadonlyArray<ProviderOwnership> = [
        { pluginId: "example/provider", localId: "fixture", driverKind: fixtureKind },
      ];
      let loaded = false;
      const outcome = yield* loadProviderPlugins(
        selection(release({ pluginId: "other/provider" })),
        () => {
          loaded = true;
          return Promise.resolve(remote(release()));
        },
        retained,
      ).pipe(Effect.result);
      expect(loaded).toBe(false);
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ProviderPluginError", stage: "selection" },
      });
    }),
  );

  it.effect.each([false, true])(
    "publishes the complete release only when all providers validate (valid=%s)",
    (valid) =>
      Effect.gen(function* () {
        const secondKind = ProviderDriverKind.make("secondFixture");
        const selected = release({
          providers: [
            { localId: "fixture", driverKind: fixtureKind, driverOrder: 50 },
            { localId: "second", driverKind: secondKind, driverOrder: 51 },
          ],
        });
        const catalog = yield* loadProviderPlugins(selection(selected), () =>
          Promise.resolve(
            remote(selected, [
              { localId: "fixture", driverKind: fixtureKind, driver: fixtureDriver },
              {
                localId: "second",
                driverKind: secondKind,
                driver: {
                  ...fixtureDriver,
                  driverKind: secondKind,
                  defaultConfig: valid ? fixtureDriver.defaultConfig : () => ({ binaryPath: 42 }),
                },
              },
            ]),
          ),
        );
        expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(
          valid ? [...driverKinds, "fixtureProvider", "secondFixture"] : driverKinds,
        );
        expect(catalog.providerPlugins[0]).toMatchObject({
          driverKinds: ["fixtureProvider", "secondFixture"],
          available: valid,
        });
      }),
  );

  it.effect("replaces a selected built-in at independent provider and usage orders", () =>
    Effect.gen(function* () {
      const replacement = {
        ...CursorDriver,
        metadata: { ...CursorDriver.metadata, displayName: "Federated Grok" },
      };
      const selected = release({
        pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
        providers: [
          { localId: "cursor", driverKind: CursorDriver.driverKind, driverOrder: 2, usageOrder: 6 },
        ],
      });
      const catalog = yield* loadProviderPlugins(selection(selected), () =>
        Promise.resolve(
          remote(selected, [
            { localId: "cursor", driverKind: CursorDriver.driverKind, driver: replacement },
          ]),
        ),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map(({ driverKind }) => driverKind)).toEqual(usageKinds);
      expect(catalog.drivers[2]?.metadata.displayName).toBe("Federated Grok");
      expect(catalog.usageDrivers[6]?.metadata.displayName).toBe("Federated Grok");
    }),
  );

  it.effect(
    "omits a disabled selected built-in and preserves every other provider and usage order",
    () =>
      Effect.gen(function* () {
        const selected = release({
          pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
          providers: [
            {
              localId: "cursor",
              driverKind: CursorDriver.driverKind,
              driverOrder: 3,
              usageOrder: 6,
            },
          ],
        });
        let loaded = false;
        const catalog = yield* loadProviderPlugins(
          { format: 1, plugins: [{ enabled: false, release: selected }] },
          () => {
            loaded = true;
            return Promise.resolve({});
          },
        );
        expect(loaded).toBe(false);
        expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(
          driverKinds.filter((kind) => kind !== "cursor"),
        );
        expect(catalog.usageDrivers.map(({ driverKind }) => driverKind)).toEqual(
          usageKinds.filter((kind) => kind !== "cursor"),
        );
        expect(catalog.providerPlugins[0]?.available).toBe(false);
      }),
  );

  it.effect("requires a usage reader when its release declares usage participation", () =>
    Effect.gen(function* () {
      const selected = release({
        providers: [
          { localId: "fixture", driverKind: fixtureKind, driverOrder: 50, usageOrder: 50 },
        ],
      });
      const { usage: _usage, ...withoutUsage } = fixtureDriver;
      const catalog = yield* loadProviderPlugins(selection(selected), () =>
        Promise.resolve(
          remote(selected, [{ localId: "fixture", driverKind: fixtureKind, driver: withoutUsage }]),
        ),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );

  it.effect("finishes startup without a stalled plugin at the deadline", () =>
    Effect.gen(function* () {
      const selected = release();
      const pending = Promise.withResolvers<unknown>();
      const loading = yield* loadProviderPlugins(selection(selected), () => pending.promise).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("10 seconds");
      const catalog = yield* Fiber.join(loading);
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );
});
